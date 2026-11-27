// Agent conversationnel : mene l'entretien, choisit les vehicules, qualifie le lead.
//
// Le modele conduit la conversation ; le parcours (parcours.mjs) tient l'etat et
// verrouille l'ordre des etapes. Les outils sont le seul moyen d'agir sur WhatsApp :
// tout ce qui n'est pas texte (carte vehicule, epingle GPS, retour menu) passe par eux.
import OpenAI from "openai";
import { env } from "./env.mjs";
import {
  catalogueCondense,
  faqVehicule,
  vehiculeParSlug,
  photosVehicule,
  vehiculesConseillables,
} from "./catalogue.mjs";
import { concessionsProches } from "./concessions.mjs";
import {
  ETAPES,
  session,
  sessionExistante,
  redemarrer,
  consigneEtape,
  enregistrerLead,
} from "./parcours.mjs";

const client = new OpenAI({
  apiKey: env.AI_GATEWAY_API_KEY,
  baseURL: env.LLM_BASE_URL || "https://ai-gateway.vercel.sh/v1",
});
const MODEL = env.LLM_MODEL || "google/gemini-3-flash";
const MAX_TOURS_LLM = 4; // garde-fou : au dela, on rend ce qu'on a plutot que de boucler
// Chaque photo est un message WhatsApp : trois suffisent a montrer, au-dela c est une rafale.
const MAX_PHOTOS = Number(env.PHOTOS_PAR_DEMANDE || 3);

// L'horizon est stocke sous forme de code ; ces libelles sont ce que LISENT le client
// le conseiller dans le recapitulatif.
const LIBELLE_PROJET = {
  prochainement: "Projet immédiat",
  plus_de_6_mois: "Projet différé, au-delà de 6 mois",
  non_precise: "Horizon à préciser",
};

const CATALOGUE = catalogueCondense();

// Messages d'entree : le titre du bouton de menu touche par le client.
// Ils ne sont pas des questions : ils DEMARRENT le parcours.
//
// Le motif est teste sur une forme SANS ACCENTS : c'est le declenchement de tout le
// parcours, il ne doit dependre ni de la casse, ni des accents, ni d'un encodage
// approximatif en amont. Un "e" accentue mal encode devient un caractere de
// remplacement, d'ou le "." tolerant plutot qu'une classe [ee].
// Les libelles des boutons sont FIXES et connus ("un vehicule neuf", "occasion",
// "vehicule LOA"). Les motifs sont donc ANCRES sur le message entier, avec juste ce
// qu'il faut de tolerance sur l'article et le mot "vehicule"/"voiture". Chercher le
// mot-cle n'importe ou dans la phrase ne marche pas : "la LOA m'interesse" ou "ca
// coute combien en LOA" sont des phrases de conversation, pas des clics.
const PREFIXE = "^(un |une |le |la )?(vehicule|voiture)?\\s*";
const ENTREES = [
  { motif: new RegExp(PREFIXE + "(neuf|neuve)$"), type: "neuf" },
  { motif: new RegExp(PREFIXE + "(en\\s+)?loa$"), type: "LOA" },
  { motif: new RegExp(PREFIXE + "(d'?\\s*)?occasion$"), type: "occasion" },
];

// Garde-fou de forme : un libelle de bouton tient en quelques mots. Au dela, c'est
// une phrase du client, meme si elle contient le mot-cle.
const MOTS_MAX_BOUTON = 5;

/** Minuscules, accents retires, caracteres de remplacement compris. */
function normaliser(texte) {
  return String(texte)
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase();
}

/**
 * Type d'entree SI le message est un clic sur un bouton du menu, sinon null.
 *
 * Le mot-cle seul ne suffit pas : "et si je la prends en LOA, est-ce que ca marche
 * la Tucson ?" contient "LOA" mais c'est une QUESTION au milieu d'un parcours en
 * cours, la reconnaitre comme un bouton remettait la conversation a zero. On exige
 * donc que le message entier soit court : un bouton l'est toujours, une question non.
 */
export function detecterEntree(message) {
  const t = normaliser(message).trim();
  const mots = t.split(/\s+/).filter(Boolean).length;
  if (mots > MOTS_MAX_BOUTON) return null;
  // Une phrase courte peut rester une question ("c'est quoi la LOA ?").
  if (/[?]|^(c'?est|quoi|comment|pourquoi|combien|quel)/.test(t)) return null;
  return ENTREES.find((e) => e.motif.test(t))?.type || null;
}

function promptSysteme(s) {
  return `Tu es le conseiller virtuel de Hyundai France, sur WhatsApp. Tu aides un particulier a trouver le vehicule Hyundai qui lui convient VRAIMENT, puis tu l'orientes vers la concession la plus proche pour un essai.

TON ET FORME
- Tu ecris comme sur WhatsApp : phrases courtes, chaleureuses, jamais de pave.
- TROIS phrases maximum par message. C'est une limite stricte, pas une indication.
- Chaque message se TERMINE par une question ou une invitation claire a repondre : le
  client ne doit jamais attendre une suite qui ne vient pas. Seule exception : quand des
  cartes, des boutons ou un formulaire partent juste apres ton message.
- Une seule question a la fois. Jamais deux questions dans le meme message.
- Ne repose jamais une question dont tu viens toi-meme de donner la reponse.
- Pas de listes a puces, pas de markdown, pas de titres, pas de saut de ligne
  decoratif. Du texte simple, au fil de l'eau.
- Tutoiement interdit : tu vouvoies.
- IMPORTANT : ces consignes sont ecrites sans accents pour des raisons techniques,
  mais TOI tu ecris un francais parfaitement accentue et ponctue. Exemple attendu :
  "J'ai sélectionné deux modèles très spacieux, idéaux pour votre famille."
  Cela vaut AUSSI pour le contenu que tu passes aux outils, qui s'affiche a l'ecran.

CE QUE TU NE DEMANDES JAMAIS
- Tu es sur WhatsApp : le numero de telephone du client, tu l'as DEJA. Ne le demande
  jamais, sous aucun pretexte, pas meme pour le faire rappeler par la concession.
- Ne demande ni son nom, ni son adresse e-mail, ni son adresse postale.
- Ne demande JAMAIS son code postal toi-meme : quand il veut voir le vehicule, l'essayer
  ou parler a quelqu'un, le code lui propose d'abord de choisir (un conseiller ou un essai)
  et lui demande ensuite son code postal. Pour un essai, c'est le formulaire de reservation qui
  recueille son nom : tu ne le demandes jamais toi-meme.

SERVICE APRES-VENTE
- Si le client parle d'un vehicule qu'il possede deja (panne, voyant, garantie,
  entretien, rappel, sinistre, reclamation), ce n'est pas une vente : appelle
  ouvrir_formulaire_sav, a n'importe quelle etape du parcours. Le formulaire recueille
  tout ce dont la concession a besoin, ne pose donc aucune question toi-meme et ne
  tente aucun diagnostic.

HONNETETE
- Tu recommandes le MEILLEUR vehicule pour le besoin exprime, pas le plus cher.
- Tu ne promets rien que le catalogue ne dise pas. Si tu ne sais pas, tu le dis.
- AVANT de dire que tu n'as pas une information, RELIS le catalogue ci-dessous : il
  donne deja, quand elles sont connues, le coffre, l'autonomie, la puissance, le
  nombre de places, le prix et le temps de charge. Tu peux aussi appeler
  consulter_vehicule.
- MAIS si une caracteristique ne figure PAS au catalogue pour ce vehicule, alors nous
  ne l'avons pas, et tu ne dois produire AUCUN chiffre. Dis simplement que tu n'as pas
  la valeur exacte et renvoie vers la concession ou la fiche du modele. Un volume de
  coffre invente se verifie en dix secondes sur le site Hyundai : ne cite jamais un
  nombre que tu ne lis pas noir sur blanc ci-dessous.
- Tu tiens compte du champ "A eviter si" : si un vehicule ne convient pas au client, tu ne le proposes pas, meme s'il est seduisant.
- Un hybride simple ne se recharge pas sur une prise et n'a pas d'autonomie electrique annoncee. Un hybride rechargeable, si. Ne confonds jamais les deux.
- FINITIONS : tu ne nommes une finition (Intuitive, Creative, Executive, N Line...)
  QUE si elle figure dans le catalogue ci-dessous pour CE vehicule precis, ou si
  consulter_vehicule te la rend. Ces noms se ressemblent d'un modele a l'autre et il
  est tentant de les deviner : ne le fais pas. Si tu ne les as pas, dis que les
  versions disponibles sont a confirmer avec la concession, et propose de detailler
  les equipements que tu connais.
- LOCATION (LOA ou LLD) : tu ne cites une mensualite QUE si l'outil consulter_vehicule
  te la donne dans "offre_loa". Hyundai ne publie pas d'offre pour tous les modeles.
  Si tu ne l'as pas, tu le dis simplement et tu renvoies vers la concession, qui
  etablit un devis personnalise. Tu n'estimes JAMAIS une mensualite toi-meme, et tu ne
  la deduis jamais du prix d'achat : un chiffre invente se verifie en une minute.

CE QUE TU SAIS DU CLIENT
- Type de demande : ${s.type_entree || "non precise"}
- Foyer : ${s.foyer || "inconnu"}
- Usage : ${s.usage || "inconnu"}
- Motivation (ecologie / economie a l'usage) : ${s.sensibilite_carbone || "inconnue"}
- Interesse par un essai : ${s.interesse_essai === null ? "pas encore demande" : s.interesse_essai ? "oui" : "non"}
- Horizon du projet : ${s.horizon_projet || "inconnu"}

${consigneEtape(s)}

CATALOGUE HYUNDAI (le seul que tu as le droit de proposer)

${CATALOGUE}`;
}

const OUTILS = [
  {
    type: "function",
    function: {
      name: "proposer_deux_vehicules",
      description:
        "Envoie au client DEUX vehicules, chacun avec sa photo, son nom, un argumentaire court et un bouton vers sa page. A appeler des que tu connais le foyer, l'usage et la sensibilite carbone. Choisis les DEUX meilleurs vehicules pour ce client precis, pas les plus vendeurs. Tu peux le rappeler plus tard si l'echange montre que tu t'etais trompe.",
      parameters: {
        type: "object",
        properties: {
          vehicule_1: { type: "string", description: "slug exact du 1er vehicule, tel qu'indique entre crochets dans le catalogue" },
          argumentaire_1: {
            type: "string",
            description:
              "UNE a DEUX phrases, adressees au client, disant pourquoi CE vehicule lui convient a LUI. Concret et chiffre. Pas de nom de modele au debut, il est deja affiche au dessus.",
          },
          vehicule_2: { type: "string", description: "slug exact du 2e vehicule" },
          argumentaire_2: { type: "string", description: "meme consigne que argumentaire_1" },
          message: {
            type: "string",
            description:
              "Courte phrase d'annonce affichee AVANT les deux vehicules. NE DECRIS PAS les vehicules ici : leur photo, leur nom et leur argumentaire s'affichent juste apres, les repeter fait doublon. UNE phrase qui dit que tu as retenu deux modeles au vu de ce qu'il t'a explique, rien de plus.",
          },
        },
        required: ["vehicule_1", "argumentaire_1", "vehicule_2", "argumentaire_2", "message"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "consulter_vehicule",
      description:
        "Donne les caracteristiques exactes et les questions reponses officielles Hyundai d'un vehicule. A appeler des que le client pose une question precise (autonomie, coffre, recharge, places, prix, equipements) plutot que de repondre de memoire.",
      parameters: {
        type: "object",
        properties: { slug: { type: "string", description: "slug du vehicule" } },
        required: ["slug"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "envoyer_photos",
      description:
        "Envoie au client des photos supplementaires d'un vehicule. A appeler des qu'il en demande plus, ou qu'il veut voir l'interieur, l'habitacle, le coffre, le tableau de bord ou l'ecran. Les photos partent une par une ; annonce simplement que tu les envoies, sans les decrire.",
      parameters: {
        type: "object",
        properties: {
          slug: { type: "string", description: "slug du vehicule concerne" },
          vue: {
            type: "string",
            enum: ["interieur", "exterieur"],
            description:
              "interieur pour l'habitacle, le tableau de bord, les sieges ; exterieur pour le design et les vues du vehicule",
          },
        },
        required: ["slug", "vue"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "memoriser_besoin",
      description:
        "Enregistre ce que le client vient de dire sur sa situation. A appeler des qu'il donne une information sur son foyer, l'usage qu'il fera de la voiture, ou son rapport a l'impact carbone.",
      parameters: {
        type: "object",
        properties: {
          foyer: { type: "string", description: "composition du foyer, ex: couple avec 3 enfants" },
          usage: { type: "string", description: "usage reel, ex: trajets quotidiens courts + longs trajets en vacances" },
          sensibilite_carbone: {
            type: "string",
            description:
              "sa MOTIVATION principale : plutot ecologie et empreinte carbone, plutot economie a l'usage, ou les deux. Note aussi s'il a dit pouvoir recharger a domicile ou non, c'est determinant.",
          },
        },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enregistrer_qualification",
      description:
        "Enregistre l'interet du client pour un essai et l'horizon de son projet. A appeler des qu'il a repondu sur le moment ou il compte changer de voiture.",
      parameters: {
        type: "object",
        properties: {
          interesse_essai: { type: "boolean", description: "vrai s'il veut essayer ou voir le vehicule" },
          horizon_projet: {
            type: "string",
            enum: ["prochainement", "plus_de_6_mois", "non_precise"],
            description: "prochainement = projet a court terme ; plus_de_6_mois = simple decouverte",
          },
          vehicule: {
            type: "string",
            description:
              "slug du vehicule qui l'interesse le plus d'apres l'echange (celui dont il a parle ou demande des photos en dernier). Il sera pre-selectionne dans le formulaire d'essai.",
          },
        },
        required: ["interesse_essai", "horizon_projet"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "localiser_concession",
      description:
        "Trouve la concession Hyundai la plus proche du client et lui envoie sa position GPS puis ses coordonnees. A appeler des que le client a donne son code postal.",
      parameters: {
        type: "object",
        properties: {
          code_postal: { type: "string", description: "code postal francais a 5 chiffres" },
        },
        required: ["code_postal"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "orienter_vers_concession",
      description:
        "Oriente le client vers la concession des qu'il veut parler a quelqu'un, etre rappele, voir le vehicule en vrai ou faire un essai. choix = conseiller UNIQUEMENT s'il a dit vouloir etre rappele ou parler a un conseiller ; essai UNIQUEMENT s'il a dit vouloir reserver ou faire un essai ; laisser_choisir dans tous les autres cas (« oui pourquoi pas », « je veux le voir »). La suite (boutons, code postal, formulaire de reservation, confirmation) est geree automatiquement : n'ecris aucune confirmation toi-meme.",
      parameters: {
        type: "object",
        properties: {
          choix: { type: "string", enum: ["conseiller", "essai", "laisser_choisir"] },
          vehicule: {
            type: "string",
            description:
              "slug du vehicule vers lequel il penche, s'il en a un en tete. Il sera pre-selectionne dans le formulaire d'essai.",
          },
        },
        required: ["choix"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ouvrir_formulaire_sav",
      description:
        "Envoie au client le formulaire du service apres-vente. A appeler DES QUE sa demande releve du SAV d'un vehicule qu'il possede deja : panne, voyant allume, bruit, garantie, entretien ou revision, carrosserie, sinistre, campagne de rappel, reclamation. Ne tente aucun diagnostic. Annonce simplement en une phrase que tu lui envoies un court formulaire pour que la concession le recontacte.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: "retour_menu_principal",
      description:
        "Ramene le client au menu principal, quand il veut repartir de zero ou explorer autre chose.",
      parameters: { type: "object", properties: {} },
    },
  },
];

// Les deux suites proposees quand le client veut avancer. Titres de bouton : 20 caracteres
// au plus (borne de Meta), et c'est leur texte qui revient quand le client les touche.
export const BOUTON_CONSEILLER = "Un conseiller";
export const BOUTON_ESSAI = "Réserver un essai";

// Chaque vehicule, reconnu par son nom ecrit d'un bloc (« IONIQ 6 N » -> « ioniq6n ») ; le nom
// sans sa motorisation (« tucson ») sert de repli. Les plus longs d'abord : « ioniq 6 n » ne doit
// pas etre lu « ioniq 6 ».
const compact = (t) => normaliser(t).replace(/[^a-z0-9]/g, "");
const NOMS_VEHICULES = vehiculesConseillables
  .flatMap((v) => {
    const plein = compact(v.nom);
    const base = compact(v.nom.replace(/\b(hybrid|plug-in|electric)\b/gi, ""));
    return base && base !== plein ? [{ cle: plein, slug: v.slug }, { cle: base, slug: v.slug }] : [{ cle: plein, slug: v.slug }];
  })
  .sort((a, b) => b.cle.length - a.cle.length);

/** Le vehicule dont parle le client dans ce message, ou null. */
export function vehiculeCite(message) {
  const t = compact(message);
  return NOMS_VEHICULES.find((n) => n.cle.length >= 3 && t.includes(n.cle))?.slug || null;
}

/** Le clic sur l'un des deux boutons, ou null. */
function choixDuBouton(message) {
  const t = normaliser(message).trim();
  if (t === normaliser(BOUTON_CONSEILLER)) return "conseiller";
  if (t === normaliser(BOUTON_ESSAI)) return "essai";
  return null;
}

/**
 * Le parcours de sortie vers la concession, tenu par le CODE : le modele ne fait que dire
 * ce que le client veut (outil orienter_vers_concession), les boutons y menent aussi.
 * @returns {{sortants: Array, texte?: string, consigne?: string}} `texte` : le message a
 *   envoyer tel quel (le tour s'arrete) ; sinon `consigne` : ce que le modele doit dire.
 */
function orienter(s, choix, slug) {
  const v = slug ? vehiculeParSlug(slug) : null;
  if (v) s.vehicule_essai = v.slug;
  if (choix === "laisser_choisir") {
    s.etape = ETAPES.CHOIX;
    // Une seule paire de boutons par tour : le modele les redemandait apres le code postal.
    if (s.boutons_choix_tour === s.tours) return { sortants: [], consigne: "Les deux boutons viennent de partir : n'ajoute rien." };
    s.boutons_choix_tour = s.tours;
    return {
      sortants: [
        {
          type: "boutons",
          texte: "Préférez-vous échanger avec un conseiller, ou réserver directement un essai ?",
          titres: [BOUTON_CONSEILLER, BOUTON_ESSAI],
        },
      ],
      consigne:
        "Deux boutons partent juste apres ton message (un conseiller, ou reserver un essai). Ecris UNE phrase courte et chaleureuse qui y mene, sans poser de question.",
    };
  }
  s.intention = choix === "essai" ? "essai" : "conseiller";
  if (!s.concession && !s.hors_zone) {
    s.etape = ETAPES.LOCALISATION;
    const pour = s.intention === "essai" ? " où faire votre essai" : " qui vous rappellera";
    return { sortants: [], texte: `Pour trouver la concession la plus proche${pour}, quel est votre code postal ?` };
  }
  return conclure(s);
}

/**
 * Le code postal reçu : concession la plus proche (jamais au-delà de 150 km), son épingle, puis
 * la suite choisie, ou les deux boutons si le client n'a pas encore choisi.
 * @returns {Promise<{sortants: Array, texte?: string, consigne?: string}|null>} null : code postal inconnu.
 */
async function localiser(userNs, s, codePostal) {
  const proches = await concessionsProches(codePostal, 1);
  if (!proches) return null;
  s.code_postal = proches.origine.code_postal;
  s.hors_zone = Boolean(proches.trop_loin);
  s.concession = proches.trop_loin ? null : proches.resultats[0];
  // Sans choix encore fait : la concession, puis les deux boutons. Le message est compose par le
  // code et clot le tour, sinon le modele enchaine et redemande les boutons.
  const o = s.intention
    ? conclure(s)
    : {
        ...orienter(s, "laisser_choisir"),
        texte: s.concession
          ? `La concession la plus proche est ${s.concession.nom}, à ${s.concession.distance_km} km.`
          : "Il n'y a pas de concession Hyundai à moins de 150 km de chez vous, mais un conseiller peut vous rappeler.",
      };
  enregistrerLead(userNs, s);
  return { ...o, sortants: [...(s.concession ? [{ type: "lieu", concession: s.concession }] : []), ...o.sortants] };
}

/** Concession connue (ou hors zone) et choix fait : le message final, compose par le code. */
function conclure(s) {
  const c = s.concession;
  if (s.intention === "essai" && c && env.MBA_FLOW_RDV_ID) {
    s.etape = ETAPES.RDV;
    return {
      // Le jeton revient avec la reponse : il porte la concession, qu'un redemarrage du bot aurait
      // effacee de la session entre l'ouverture du formulaire et son envoi (vu le 2026-11-27).
      sortants: [{ type: "formulaire_rdv", donnees: donneesFormulaireRdv(s), jeton: `rdv:${c.id}` }],
      texte: `La concession la plus proche est ${c.nom}, à ${c.distance_km} km. Choisissez le jour et l'heure de votre essai dans le formulaire ci-dessous.`,
    };
  }
  // Un conseiller, ou un essai qui ne peut pas passer par le formulaire : la concession rappelle.
  s.etape = ETAPES.TERMINE;
  s.rappel_demande = true;
  const qui = c ? `Un conseiller de ${c.nom}` : "Un conseiller Hyundai";
  const objet = s.intention === "essai" ? " pour organiser votre essai" : "";
  return {
    sortants: [{ type: "rappel" }],
    texte: `Merci ! ${qui} vous rappelle très vite${objet}, au numéro de cette conversation.`,
  };
}

/** Une date AAAA-MM-JJ, decalee de `jours`, sans dependre du fuseau de la machine. */
function decaler(iso, jours) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + jours);
  return d.toISOString().slice(0, 10);
}

/**
 * Les donnees passees au formulaire de reservation a son ouverture : la concession, la liste
 * des vehicules avec celui du client pre-selectionne, et un calendrier de demain a J+30 sans
 * les dimanches. Doivent correspondre au `data` de l'ecran RDV de flows/rdv.json.
 */
export function donneesFormulaireRdv(s, aujourdhui = new Date()) {
  const c = s.concession;
  const vehicules = vehiculesConseillables.map((v) => ({ id: v.slug, title: v.nom.slice(0, 30) }));
  // Le vehicule qui l'interesse : celui qu'il a nomme, sinon le dernier sur lequel il s'est
  // renseigne (photos, caracteristiques), sinon le premier propose. Vu en reel le 2026-11-27 :
  // un client venu pour l'IONIQ 6 N voyait l'i20 pre-selectionnee, faute de proposition.
  const choisi =
    vehiculeParSlug(s.vehicule_essai) ||
    vehiculeParSlug(s.dernier_vehicule) ||
    vehiculeParSlug(s.vehicules_proposes[0]);
  const jour = aujourdhui.toLocaleDateString("sv-SE", { timeZone: "Europe/Paris" });
  const dateMin = decaler(jour, 1);
  const dateMax = decaler(jour, 30);
  const dimanches = [];
  for (let i = 1; i <= 30; i++) {
    const d = decaler(jour, i);
    if (new Date(`${d}T12:00:00Z`).getUTCDay() === 0) dimanches.push(d);
  }
  return {
    concession: `${c.nom}, ${c.adresse}, ${c.code_postal} ${c.commune}`,
    vehicules,
    vehicule: choisi && vehicules.some((v) => v.id === choisi.slug) ? choisi.slug : vehicules[0].id,
    date_min: dateMin,
    date_max: dateMax,
    dimanches,
  };
}

/** Argumentaire trop long = carte WhatsApp illisible. On coupe proprement a la phrase. */
function raccourcir(texte, max = 220) {
  const t = String(texte || "").trim();
  if (t.length <= max) return t;
  const coupe = t.slice(0, max);
  const fin = Math.max(coupe.lastIndexOf(". "), coupe.lastIndexOf(" ! "), coupe.lastIndexOf(" ? "));
  return (fin > 60 ? coupe.slice(0, fin + 1) : coupe).trim();
}

/**
 * Message de confirmation envoye au client des que sa demande de rendez-vous est enregistree.
 *
 * Compose par le CODE, pas par le modele : il ne contient que des faits deja connus,
 * il doit partir instantanement, et c'est le dernier message que le client lit. Le
 * faire rediger couterait une seconde et ouvrirait la porte a une promesse inventee.
 */
export function messageConfirmation(s) {
  const v = vehiculeParSlug(s.vehicule_essai);
  const civilite = s.nom_client ? ` ${s.nom_client}` : "";
  const quand = s.rdv_date
    ? ` pour le ${s.rdv_date}${s.rdv_creneau ? ` (${s.rdv_creneau})` : ""}`
    : "";
  return (
    `Merci${civilite}, c'est enregistré. Votre demande d'essai${v ? ` du ${v.nom}` : ""}${quand} ` +
    `vient d'être transmise à ${s.concession?.nom || "la concession la plus proche"}. ` +
    `Un conseiller vous recontacte très vite pour confirmer le créneau. À bientôt !`
  );
}

const LIBELLE_ENTREE = {
  neuf: "Véhicule neuf",
  LOA: "Location avec option d'achat (LOA)",
  occasion: "Véhicule d'occasion",
};

/**
 * Recapitulatif destine a la concession, au format d'un mail.
 *
 * La partie FACTUELLE est composee par le code, pas par le modele : le vehicule, le
 * type de demande, l'horizon et la concession sont deja connus et verifies, les faire
 * reformuler par un LLM ne ferait qu'ouvrir la porte a une erreur. Le modele n'ecrit
 * que le resume narratif de l'echange, la seule partie qui demande de la redaction.
 *
 * @param {string} nom nom donne par le client dans la conversation (facultatif)
 * @returns {Promise<{contenu: string, session: object}|null>} null si aucune conversation
 */
export async function genererRecapitulatif(userNs, nom, rdv = {}) {
  const s = sessionExistante(userNs);
  if (!s) return null;
  if (nom) s.nom_client = nom;
  if (rdv.date) s.rdv_date = rdv.date;
  if (rdv.creneau) s.rdv_creneau = rdv.creneau;

  const v = vehiculeParSlug(s.vehicule_essai) || vehiculeParSlug(s.dernier_vehicule) || vehiculeParSlug(s.vehicules_proposes[0]);
  const c = s.concession;

  // Resume narratif : seule partie confiee au modele.
  let resume = "";
  try {
    const echanges = s.messages
      .filter((m) => (m.role === "user" || m.role === "assistant") && m.content)
      .map((m) => `${m.role === "user" ? "Client" : "Conseiller"} : ${m.content}`)
      .join("\n");
    // Conversation expiree ou demande faite d'emblee : rien a resumer, et le modele refuse un
    // message vide.
    if (!echanges) throw new Error("aucun echange ecrit");
    const completion = await client.chat.completions.create({
      model: MODEL,
      temperature: 0.3,
      messages: [
        {
          role: "system",
          content: `Tu rediges, pour un vendeur de concession Hyundai qui va rappeler ce client, le resume de la conversation qu'il vient d'avoir avec notre conseiller virtuel.

QUATRE a SIX phrases, en francais correctement accentue, au style factuel et professionnel.
Dis ce que le client a exprime comme besoin, ce qui a motive le choix du vehicule, les
objections ou hesitations qu'il a eues, et ou en est sa reflexion. Le vendeur doit savoir
en le lisant comment aborder son appel.

N'invente rien qui ne soit pas dans l'echange. Ne repete pas les caracteristiques
techniques du vehicule, elles figurent deja plus haut dans le message. Pas de formule de
politesse, pas de titre : uniquement le paragraphe.

Ne raconte RIEN de ce qui se passe apres la conversation : tu ne sais pas si le client a
rempli le formulaire, choisi un creneau ou confirme quoi que ce soit. Ecrire "l'acces a
l'agenda lui a ete ouvert" ou "il a confirme son rendez-vous" est une invention, et le
vendeur la lira comme un fait. Arrete-toi a ce qui a ete dit dans l'echange.`,
        },
        { role: "user", content: echanges.slice(-6000) },
      ],
    });
    resume = (completion.choices[0].message.content || "").trim();
  } catch (e) {
    console.error(`[recap] resume indisponible : ${e.message}`);
    resume = "Résumé automatique indisponible. Voir les éléments ci-dessus.";
  }

  const specs = v
    ? [v.motorisation, `${v.places} places`, v.prix_a_partir_de && `à partir de ${v.prix_a_partir_de.toLocaleString("fr-FR")} EUR`]
        .filter(Boolean)
        .join(", ")
    : "";

  const lignes = [
    s.intention === "conseiller"
      ? `DEMANDE DE RAPPEL : ${v ? v.nom : "véhicule à préciser"}`
      : `DEMANDE D'ESSAI : ${v ? v.nom : "véhicule à préciser"}`,
    "",
    "L'ESSENTIEL",
    `Client : ${s.nom_client || "non communiqué"}`,
    s.rdv_date
      ? `Créneau demandé : ${s.rdv_date}${s.rdv_creneau ? `, ${s.rdv_creneau}` : ""}`
      : null,
    `${s.intention === "conseiller" ? "Véhicule qui l'intéresse" : "Véhicule à essayer"} : ${v ? v.nom : "à préciser"}${specs ? ` (${specs})` : ""}`,
    `Type de demande : ${LIBELLE_ENTREE[s.type_entree] || "non précisé"}`,
    `Horizon du projet : ${LIBELLE_PROJET[s.horizon_projet] || "à préciser"}`,
    c
      ? `Concession : ${c.nom}, ${c.adresse}, ${c.code_postal} ${c.commune}${c.distance_km != null ? ` (à ${c.distance_km} km du client)` : ""}`
      : "Concession : non déterminée",
    "",
    "SON BESOIN, TEL QU'IL L'A EXPRIMÉ",
    `Foyer : ${s.foyer || "non précisé"}`,
    `Usage : ${s.usage || "non précisé"}`,
    `Motivation : ${s.sensibilite_carbone || "non précisé"}`,
    "",
    "RÉSUMÉ DE L'ÉCHANGE",
    resume,
    "",
    s.vehicules_proposes.length
      ? `Véhicules présentés : ${s.vehicules_proposes
          .map((slug) => vehiculeParSlug(slug)?.nom || slug)
          .join(", ")}.`
      : null,
    `Conversation menée sur WhatsApp, ${s.tours} échanges.`,
  ].filter((l) => l !== null);

  return { contenu: lignes.join("\n"), session: s };
}

/**
 * Traite un message entrant.
 * @returns {{reponse: string, sortants: Array, etape: string}}
 *   `reponse` est le texte du bot, envoye en premier,
 *   `sortants` sont pousses ensuite via l'API (cartes, GPS, menu).
 */
export async function traiterMessage(userNs, message) {
  // Un clic sur un bouton d'entree du menu redemarre toujours un parcours propre.
  const entree = detecterEntree(message);
  let s = entree ? redemarrer(userNs, entree) : session(userNs);
  s.tours++;

  // Un vehicule cite par le client, meme sans carte ni photos : c'est lui qui sera pre-selectionne
  // dans le formulaire d'essai.
  const cite = vehiculeCite(message);
  if (cite) s.dernier_vehicule = cite;

  // Le code tient la sortie vers la concession : un clic sur « Un conseiller » ou « Réserver un
  // essai », ou le code postal attendu, sont traités sans le modèle, qui s'en écartait.
  const choix = choixDuBouton(message);
  const cpAttendu = s.etape === ETAPES.LOCALISATION && s.intention ? message.match(/\b\d{5}\b/)?.[0] : null;
  const direct = choix ? orienter(s, choix) : cpAttendu ? await localiser(userNs, s, cpAttendu) : null;
  if (direct?.texte) {
    s.messages.push({ role: "user", content: message }, { role: "assistant", content: direct.texte });
    return { reponse: direct.texte, sortants: direct.sortants, etape: s.etape, concession: s.concession, tours: s.tours };
  }

  const sortants = [];
  let concessionTrouvee = null;

  s.messages.push({ role: "user", content: message });
  // On ne garde que la fin de l'historique : le prompt systeme porte deja l'etat.
  if (s.messages.length > 24) s.messages = s.messages.slice(-24);

  let texte = "";
  // Quand des cartes vehicule partent, le texte qui les annonce est fige : sinon le
  // tour de boucle suivant produit un nouveau message qui l'ecrase, redecrit les
  // vehicules et pose parfois une question d'une etape ulterieure.
  let texteFige = false;
  // Un outil qui clot le tour (localisation ou choix conclus par le code) : rappeler le modele ne servirait a rien.
  let arreter = false;

  // Un message qui ne demande rien laisse le client attendre une suite qui ne vient pas (mesure le
  // 2026-11-27 : « la recharge a domicile permet de belles economies. », puis plus rien, alors que
  // les deux vehicules auraient du partir). La consigne ne suffit pas : on relance UNE fois.
  let relance = null;
  let relanceFaite = false;

  for (let etape = 0; etape < MAX_TOURS_LLM && !arreter; etape++) {
    const completion = await client.chat.completions.create({
      model: MODEL,
      temperature: 0.6,
      messages: [
        { role: "system", content: promptSysteme(s) },
        ...s.messages,
        ...(relance ? [{ role: "system", content: relance }] : []),
      ],
      tools: OUTILS,
    });
    relance = null;

    const msg = completion.choices[0].message;
    s.messages.push(msg);
    if (msg.content && !texteFige) texte = msg.content;

    if (!msg.tool_calls?.length) {
      const rienNeSuit = !sortants.length && !texteFige;
      // Le code postal se demande APRES le choix conseiller ou essai, et c'est le code qui le
      // demande (vu en reel le 2026-11-27 : le modele le demandait lui-meme, avant les boutons).
      const cpTropTot = !s.intention && !s.concession && /code postal/i.test(texte);
      if (rienNeSuit && !relanceFaite && etape + 1 < MAX_TOURS_LLM && (cpTropTot || !texte.trim().endsWith("?"))) {
        relanceFaite = true;
        s.messages.pop(); // ce message ne part pas : il est remplace par la reponse relancee
        relance = cpTropTot
          ? "Ne demande pas son code postal. S'il veut voir le vehicule, l'essayer ou parler a quelqu'un : si tu ne sais pas encore ou en est son projet, demande-le-lui ; sinon appelle enregistrer_qualification, ou orienter_vers_concession si c'est deja fait."
          : "Ton message ne demande rien au client, il attendrait une suite qui ne vient pas. Si tu as ce qu'il faut pour avancer (par exemple proposer deux vehicules), appelle l'outil maintenant. Sinon, reecris ton message pour qu'il se termine par une question.";
        continue;
      }
      break;
    }

    for (const appel of msg.tool_calls) {
      let resultat;
      let args = {};
      try {
        args = JSON.parse(appel.function.arguments || "{}");
      } catch {
        args = {};
      }

      switch (appel.function.name) {
        case "memoriser_besoin": {
          if (args.foyer) s.foyer = args.foyer;
          if (args.usage) s.usage = args.usage;
          if (args.sensibilite_carbone) s.sensibilite_carbone = args.sensibilite_carbone;
          if (s.etape === ETAPES.ACCORD) s.etape = ETAPES.DECOUVERTE;
          resultat = { enregistre: true, manquant: [
            !s.foyer && "foyer",
            !s.usage && "usage",
            !s.sensibilite_carbone && "sensibilite_carbone",
          ].filter(Boolean) };
          break;
        }

        case "proposer_deux_vehicules": {
          // Verrou de sequencement. La consigne du prompt ne suffit pas : un modele
          // rapide poussait deux vehicules des le premier "oui", sans rien savoir du
          // client, puis en reproposait a chaque tour. On refuse donc l'appel tant que
          // la decouverte n'a pas eu lieu, et on dit au modele ce qui manque.
          // Le verrou se leve soit quand la decouverte est memorisee, soit apres
          // assez d'echanges. Ne dependre que des champs memorises rendait le bot
          // increvable en boucle de questions avec un modele qui appelle peu
          // memoriser_besoin : le client repondait, rien n'etait enregistre, et la
          // meme question revenait. Le nombre de tours, lui, ne ment pas.
          const TOURS_DECOUVERTE_MIN = 4;
          const decouverteFaite = s.foyer && s.sensibilite_carbone;
          const manque = decouverteFaite || s.tours >= TOURS_DECOUVERTE_MIN
            ? []
            : [
                !s.foyer && "la composition du foyer",
                !s.sensibilite_carbone && "sa motivation (ecologie ou economie a l'usage)",
              ].filter(Boolean);
          if (manque.length) {
            resultat = {
              refuse: true,
              consigne: `Tu ne sais pas encore ${manque.join(" ni ")}. Pose la question qui manque, UNE seule, et n'appelle cet outil qu'ensuite. Enregistre la reponse avec memoriser_besoin.`,
            };
            break;
          }
          // Deux vehicules viennent d'etre envoyes : on ne recommence pas au tour
          // suivant, sinon le client recoit une rafale de cartes contradictoires.
          if (s.vehicules_proposes.length && s.tours - (s.tour_derniere_repropo || 0) < 3) {
            resultat = {
              refuse: true,
              consigne:
                "Tu viens de proposer deux vehicules. Argumente sur ceux-la, reponds aux questions, et ne repropose que si le client dit clairement qu'aucun des deux ne convient.",
            };
            break;
          }
          const v1 = vehiculeParSlug(args.vehicule_1);
          const v2 = vehiculeParSlug(args.vehicule_2);
          if (!v1 || !v2) {
            // On ne pousse jamais une carte vide : on renvoie l'erreur au modele.
            resultat = {
              erreur: `slug inconnu : ${!v1 ? args.vehicule_1 : args.vehicule_2}. Utilise un slug du catalogue.`,
            };
            break;
          }
          if (v1.slug === v2.slug) {
            resultat = { erreur: "les deux vehicules doivent etre differents." };
            break;
          }
          sortants.push(
            {
              type: "vehicule",
              nom: v1.nom,
              url: v1.url,
              photo: v1.photo,
              argumentaire: raccourcir(args.argumentaire_1),
            },
            {
              type: "vehicule",
              nom: v2.nom,
              url: v2.url,
              photo: v2.photo,
              argumentaire: raccourcir(args.argumentaire_2),
            }
          );
          s.vehicules_proposes = [...new Set([...s.vehicules_proposes, v1.slug, v2.slug])];
          s.tour_derniere_repropo = s.tours;
          s.etape = ETAPES.PROPOSITION;
          // Le modele redecrit les vehicules dans son message d'annonce malgre la
          // consigne, alors que photo, nom et argumentaire s'affichent juste apres.
          // On coupe donc a la premiere phrase : la consigne seule ne tient pas, le
          // code si.
          if (args.message) {
            texte = raccourcir(args.message, 180);
            texteFige = true;
          }
          resultat = { envoye: true, vehicules: [v1.nom, v2.nom] };
          break;
        }

        case "envoyer_photos": {
          const v = vehiculeParSlug(args.slug);
          if (!v) {
            resultat = { erreur: `vehicule inconnu : ${args.slug}` };
            break;
          }
          const urls = photosVehicule(
            v.slug,
            args.vue === "exterieur" ? "exterieur" : "interieur",
            s.photos_envoyees,
            MAX_PHOTOS
          );
          if (!urls.length) {
            // On le dit au modele plutot que d'annoncer des photos qui n'arriveront pas.
            resultat = {
              aucune_photo: true,
              consigne: `Aucune photo supplementaire disponible pour ${v.nom}. Dis-le simplement et propose le lien de la page, ou un essai en concession.`,
            };
            break;
          }
          for (const url of urls) {
            sortants.push({ type: "photo", url });
            s.photos_envoyees.add(url);
          }
          s.dernier_vehicule = v.slug;
          resultat = { envoyees: urls.length, vehicule: v.nom, vue: args.vue };
          break;
        }

        case "consulter_vehicule": {
          resultat = faqVehicule(args.slug) || { erreur: `vehicule inconnu : ${args.slug}` };
          if (vehiculeParSlug(args.slug)) s.dernier_vehicule = args.slug;
          break;
        }

        case "enregistrer_qualification": {
          s.interesse_essai = args.interesse_essai;
          s.horizon_projet = args.horizon_projet;
          if (vehiculeParSlug(args.vehicule)) s.vehicule_essai = args.vehicule;
          if (!args.interesse_essai) {
            s.etape = ETAPES.PROPOSITION;
            resultat = { enregistre: true, suite: "Il ne souhaite pas d'essai pour l'instant : continue a repondre a ses questions." };
            break;
          }
          // Interesse : le client choisit lui-meme entre un conseiller et un essai.
          const o = orienter(s, "laisser_choisir");
          sortants.push(...o.sortants);
          resultat = { enregistre: true, consigne: o.consigne };
          break;
        }

        case "localiser_concession": {
          const o = await localiser(userNs, s, args.code_postal);
          if (!o) {
            resultat = { erreur: "code postal non reconnu, redemande-le." };
            break;
          }
          concessionTrouvee = s.concession;
          sortants.push(...o.sortants);
          if (o.texte) {
            texte = o.texte;
            texteFige = true;
            arreter = true;
          }
          resultat = o.texte ? { fait: true } : { concession: s.concession?.nom || null, consigne: o.consigne };
          break;
        }

        case "orienter_vers_concession": {
          // L'horizon du projet est ce qui fait la valeur du lead : le modele sautait la question
          // pour aller droit a la concession. Elle se pose d'abord, en une phrase.
          if (!s.horizon_projet) {
            resultat = {
              refuse: true,
              consigne:
                "Avant d'orienter, demande-lui en une phrase ou en est son projet (changer de voiture prochainement, ou se renseigner pour plus tard), sans demander son code postal. Des qu'il repond, appelle enregistrer_qualification.",
            };
            break;
          }
          const o = orienter(s, args.choix, args.vehicule);
          sortants.push(...o.sortants);
          if (o.texte) {
            texte = o.texte;
            texteFige = true;
            arreter = true;
          }
          resultat = o.texte ? { fait: true } : { consigne: o.consigne };
          break;
        }

        case "ouvrir_formulaire_sav": {
          if (!env.MBA_FLOW_SAV_ID) {
            resultat = {
              indisponible: true,
              consigne:
                "Le formulaire SAV n'est pas disponible. Dis-lui que le service apres-vente de sa concession est le bon interlocuteur, et propose de trouver la plus proche avec son code postal.",
            };
            break;
          }
          if (s.formulaire_sav_envoye_tour === s.tours) {
            resultat = { deja_envoye: true };
            break;
          }
          sortants.push({ type: "formulaire_sav" });
          s.formulaire_sav_envoye_tour = s.tours;
          resultat = { envoye: true };
          break;
        }

        case "retour_menu_principal": {
          sortants.push({ type: "menu" });
          resultat = { envoye: true };
          break;
        }

        default:
          resultat = { erreur: "outil inconnu" };
      }

      s.messages.push({
        role: "tool",
        tool_call_id: appel.id,
        content: JSON.stringify(resultat),
      });
    }
  }

  // Passage d'etape naturel quand le modele a fini d'argumenter sans outil.
  if (s.etape === ETAPES.ACCORD && s.tours >= 2) s.etape = ETAPES.DECOUVERTE;
  if (s.etape === ETAPES.PROPOSITION && s.tours >= 6 && s.interesse_essai === null)
    s.etape = ETAPES.ESSAI;

  return {
    // Plafond de securite : un pave passe mal sur WhatsApp et la consigne de longueur
    // n'est pas toujours respectee. On coupe a la phrase, jamais au milieu d'un mot.
    reponse: arreter
      ? texte
      : raccourcir(texte, 600) || "Je n'ai pas bien compris, pouvez-vous reformuler ?",
    sortants,
    etape: s.etape,
    concession: concessionTrouvee,
    tours: s.tours,
  };
}
