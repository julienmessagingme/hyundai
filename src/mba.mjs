// Client de l'API publique de messagingme-mba (Messaging Me), mode « Mon application répond ».
//
// Entrée : messagingme-mba nous envoie `conversation.needs_reply` pour chaque message que personne
// ne tient, signé au format Standard Webhooks. Sortie : `POST /v1/messages`, le corps de Meta tel
// quel (texte, image, lieu, boutons, bouton lien), adressé à la fiche par `contactId`.
//
// Plus de user fields ni de nodes : chaque message est composé ici et part en un appel. Le délai
// de propagation qu'exigeait l'ancien canal disparaît avec eux.
import crypto from "node:crypto";
import { env } from "./env.mjs";

const BASE = env.MBA_API_BASE || "https://api.messagingme.app";
const CLE = env.MBA_API_KEY;
// Entre deux messages : l'API livre dans l'ordre d'envoi, mais WhatsApp peut réordonner deux
// messages trop rapprochés, surtout une image derrière un texte.
const GAP_MS = Number(env.MBA_MSG_GAP_MS || 700);
const DELAI_APRES_TEXTE_MS = Number(env.MBA_DELAI_APRES_TEXTE_MS || 1200);
// Tolérance d'horloge sur l'horodatage signé : au-delà, un événement rejoué est refusé.
const TOLERANCE_S = 5 * 60;

export const mbaActif = Boolean(CLE);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Vérifie la signature Standard Webhooks AVANT toute lecture du corps.
 * `webhook-signature` porte une ou plusieurs signatures `v1,<base64>` séparées par des espaces
 * (deux pendant les 24 h qui suivent un renouvellement du secret).
 */
export function signatureValide(secret, headers, corpsBrut) {
  const id = headers["webhook-id"];
  const ts = headers["webhook-timestamp"];
  const sig = headers["webhook-signature"];
  if (!secret || !id || !ts || !sig) return false;
  if (Math.abs(Date.now() / 1000 - Number(ts)) > TOLERANCE_S) return false;
  const cle = Buffer.from(String(secret).replace(/^whsec_/, ""), "base64");
  const attendue = crypto.createHmac("sha256", cle).update(`${id}.${ts}.${corpsBrut}`).digest();
  return String(sig)
    .split(" ")
    .map((s) => s.split(",")[1])
    .filter(Boolean)
    .some((b64) => {
      const recue = Buffer.from(b64, "base64");
      return recue.length === attendue.length && crypto.timingSafeEqual(recue, attendue);
    });
}

async function requete(methode, chemin, corps) {
  const res = await fetch(BASE + chemin, {
    method: methode,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + CLE },
    body: JSON.stringify(corps),
    signal: AbortSignal.timeout(15000),
  });
  if (res.ok) return { ok: true };
  const r = await res.json().catch(() => ({}));
  const erreur = `${res.status} ${r.code || r.error || ""} ${r.reason || r.message || ""}`.trim();
  console.error(`[mba] echec ${methode} ${chemin} : ${erreur}`);
  return { ok: false, erreur };
}

/** Envoie un message au format de Meta. Une erreur réseau est rendue, jamais levée. */
async function envoyer(contactId, contenu) {
  if (!mbaActif) return { ok: false, erreur: "MBA_API_KEY absent" };
  try {
    return await requete("POST", "/v1/messages", { contactId, ...contenu });
  } catch (e) {
    return { ok: false, erreur: String(e.message) };
  }
}

/** Coupe à la borne de Meta, sans casser un caractère. */
const borne = (texte, max) => {
  const t = Array.from(String(texte || "").trim());
  return t.length <= max ? t.join("") : t.slice(0, max - 1).join("") + "…";
};

export const envoyerTexte = (contactId, texte) =>
  String(texte || "").trim()
    ? envoyer(contactId, { type: "text", text: { body: borne(texte, 4096) } })
    : Promise.resolve({ ok: true });

/** Carte véhicule : photo en en-tête, nom et argumentaire, bouton vers la page Hyundai. */
function carteVehicule(v) {
  return {
    type: "interactive",
    interactive: {
      type: "cta_url",
      ...(v.photo ? { header: { type: "image", image: { link: v.photo } } } : {}),
      body: { text: borne(`*${v.nom}*\n${v.argumentaire}`, 1024) },
      action: { name: "cta_url", parameters: { display_text: "Voir le modèle", url: v.url } },
    },
  };
}

/** Des boutons de réponse. Le titre touché nous revient comme texte du message suivant. */
function boutons(texte, titres, image) {
  return {
    type: "interactive",
    interactive: {
      type: "button",
      ...(image ? { header: { type: "image", image: { link: image } } } : {}),
      body: { text: borne(texte, 1024) },
      action: {
        buttons: titres.map((title, i) => ({ type: "reply", reply: { id: `choix_${i + 1}`, title } })),
      },
    },
  };
}

// « Véhicule neuf » et « Véhicule LOA » sont reconnus par `detecterEntree` comme un clic d'entrée ;
// « Service après-vente » ouvre le formulaire SAV sans passer par le modèle (`BOUTON_SAV`).
export const BOUTON_SAV = "Service après-vente";
// La photo du message d'accueil, servie par le dépôt public (WhatsApp va la chercher par son adresse).
const IMAGE_ACCUEIL =
  env.MBA_IMAGE_ACCUEIL || "https://raw.githubusercontent.com/julienmessagingme/hyundai/main/public/accueil.jpg";
export const MENU = boutons(
  "Bonjour ! Je suis le conseiller virtuel Hyundai. Je peux vous présenter nos modèles et nos offres, vous envoyer des photos, ou répondre à vos questions sur un véhicule.\n\nAppuyez sur un des boutons ci-dessous, ou posez-nous directement votre question !",
  ["Véhicule neuf", "Véhicule LOA", BOUTON_SAV],
  IMAGE_ACCUEIL
);

export const envoyerMenu = (contactId) => envoyer(contactId, MENU);

// Le dernier message d'un parcours (rappel demandé, essai réservé, demande SAV) porte ce bouton plutôt que de
// renvoyer le menu de démarrage : le client reprend l'échange là où il en était.
export const BOUTON_REPRENDRE = "Reprendre l'échange";
export const envoyerAvecReprise = (contactId, texte) => envoyer(contactId, boutons(texte, [BOUTON_REPRENDRE]));

// Le WhatsApp Flow SAV (flows/sav.json), publié dans le WhatsApp Manager du numéro. Ses réponses reviennent dans
// `form_response` de conversation.needs_reply, avec `formulaire: "sav"` posé par son action finale.
const FLOW_SAV_ID = env.MBA_FLOW_SAV_ID;
export const formulaireSavDisponible = Boolean(FLOW_SAV_ID);
export const envoyerFormulaireSav = (contactId) => envoyer(contactId, formulaireSav());

function formulaireSav() {
  return {
    type: "interactive",
    interactive: {
      type: "flow",
      body: { text: "Pour que la bonne concession vous recontacte, décrivez votre demande en une minute." },
      action: {
        name: "flow",
        parameters: {
          flow_message_version: "3",
          flow_id: FLOW_SAV_ID,
          flow_token: "sav",
          flow_cta: "Décrire ma demande",
          flow_action: "navigate",
          flow_action_payload: { screen: "SAV" },
        },
      },
    },
  };
}

/** Épingle GPS d'une concession. */
export const envoyerLieu = (contactId, c) =>
  envoyer(contactId, {
    type: "location",
    location: {
      latitude: c.latitude,
      longitude: c.longitude,
      name: borne(c.nom, 1000),
      address: borne(`${c.adresse}, ${c.code_postal} ${c.commune}`, 1000),
    },
  });

// Le WhatsApp Flow de réservation d'essai (flows/rdv.json). Il s'ouvre avec ses données : la
// concession, la liste des véhicules (celui du client pré-sélectionné) et le calendrier
// (`donneesFormulaireRdv`, src/agent.mjs). Sa réponse revient avec `formulaire: "rdv"`.
const FLOW_RDV_ID = env.MBA_FLOW_RDV_ID;

function formulaireRdv(donnees, jeton) {
  return {
    type: "interactive",
    interactive: {
      type: "flow",
      body: { text: "Choisissez le véhicule, le jour et l'heure de votre essai." },
      action: {
        name: "flow",
        parameters: {
          flow_message_version: "3",
          flow_id: FLOW_RDV_ID,
          flow_token: jeton || "rdv",
          flow_cta: "Réserver mon essai",
          flow_action: "navigate",
          flow_action_payload: { screen: "RDV", data: donnees },
        },
      },
    },
  };
}

/**
 * Écrit des champs sur la fiche du contact (le récapitulatif d'un rendez-vous) : le lead se lit
 * alors dans le mini-CRM de l'espace. Le champ doit exister dans l'espace, sinon l'API refuse.
 */
export async function ecrireFiche(contactId, fields) {
  if (!mbaActif) return { ok: false, erreur: "MBA_API_KEY absent" };
  try {
    return await requete("PATCH", `/v1/contacts/${encodeURIComponent(contactId)}`, { fields });
  } catch (e) {
    return { ok: false, erreur: String(e.message) };
  }
}

/** Envoie une suite de messages dans l'ordre, espacés pour que WhatsApp la respecte. */
export async function envoyerSortants(contactId, sortants) {
  const resultats = [];
  for (const m of sortants) {
    if (m.type === "texte") {
      resultats.push(await envoyerTexte(contactId, m.texte));
      // Une image met plus de temps à s'afficher : sans cette marge, elle passe devant le texte
      // qui l'annonce.
      await sleep(DELAI_APRES_TEXTE_MS);
      continue;
    }
    if (m.type === "vehicule") resultats.push(await envoyer(contactId, carteVehicule(m)));
    else if (m.type === "photo") resultats.push(await envoyer(contactId, { type: "image", image: { link: m.url } }));
    else if (m.type === "lieu") resultats.push(await envoyerLieu(contactId, m.concession));
    else if (m.type === "boutons") resultats.push(await envoyer(contactId, boutons(m.texte, m.titres)));
    else if (m.type === "formulaire_rdv") resultats.push(await envoyer(contactId, formulaireRdv(m.donnees, m.jeton)));
    else if (m.type === "menu") resultats.push(await envoyerMenu(contactId));
    else if (m.type === "formulaire_sav") resultats.push(await envoyerFormulaireSav(contactId));
    await sleep(GAP_MS);
  }
  return resultats;
}
