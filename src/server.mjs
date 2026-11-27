// Serveur webhook : le cerveau du bot, branché sur messagingme-mba en mode « Mon application répond ».
//
// messagingme-mba nous envoie `conversation.needs_reply` pour chaque message que personne ne tient.
// On acquitte en 200 tout de suite (au-delà de 10 s, il réessaie), puis on traite en tâche de fond :
// tour du modèle, puis envoi de chaque message par l'API publique (texte, cartes, GPS, boutons).
import http from "node:http";
import { z } from "zod";
import { env, exigerVariables } from "./env.mjs";
import { traiterMessage, detecterEntree } from "./agent.mjs";
import {
  signatureValide, envoyerSortants, envoyerTexte, envoyerMenu, mbaActif,
  BOUTON_SAV, envoyerFormulaireSav, formulaireSavDisponible, BOUTON_REPRENDRE, envoyerAvecReprise,
} from "./mba.mjs";
import { traiterReponseSav } from "./sav.mjs";
import { traiterReponseRdv, finaliserRappel } from "./rdv.mjs";
import { purger, nombreSessions, sessionExistante, session } from "./parcours.mjs";

exigerVariables(["MBA_WEBHOOK_SECRET", "AI_GATEWAY_API_KEY"]);

const PORT = Number(env.PORT || 8150);
const HOST = env.HOST || "0.0.0.0";
const SECRET = env.MBA_WEBHOOK_SECRET;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// L'événement `conversation.needs_reply`, lu par Zod après la signature : seuls les champs dont le bot
// se sert, le reste est ignoré.
const schemaEvenement = z.object({
  id: z.string().min(1),
  type: z.string(),
  data: z
    .object({
      contact: z.object({ id: z.string().min(1) }).nullable().optional(),
      text: z.string().nullable().optional(),
      transcription: z.string().nullable().optional(),
      form_response: z.record(z.unknown()).nullable().optional(),
    })
    .optional(),
});

/** « Bonjour », « salut ! », « hello » : un premier message qui n'attend que le menu. */
function estUneSalutation(message) {
  const t = normaliser(message).replace(/[^a-z\s]/g, " ").trim();
  const mots = t.split(/s+/).filter(Boolean);
  return mots.length <= 3 && (mots.length === 0 || /^(bonjour|bonsoir|salut|hello|coucou|hey|bjr|slt|cc|hi|yo|allo)$/.test(mots[0]));
}

const normaliser = (t) => String(t).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
const NORME_SAV = normaliser(BOUTON_SAV);

function repondre(res, code, objet) {
  const corps = JSON.stringify(objet);
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(corps),
  });
  res.end(corps);
}

function lireCorps(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 1e6) reject(new Error("corps trop volumineux"));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

// Un même événement revient au réessai et au rejeu, sous le même identifiant : traité une fois.
// En mémoire, sur 25 h (les réessais durent 24 h). Un redémarrage l'oublie, coût assumé : au pire
// un message rejoué juste après un redémarrage reçoit une seconde réponse.
const DEJA_VUS_MS = 25 * 60 * 60 * 1000;
const dejaVus = new Map();
function premiereFois(id) {
  if (dejaVus.has(id)) return false;
  dejaVus.set(id, Date.now());
  return true;
}

// Un contact qui écrit deux messages coup sur coup : le second attend la fin du premier, sinon les
// deux tours lisent et écrivent la même session en même temps et les réponses se croisent.
const files = new Map();
function enFile(contactId, tache) {
  const suite = (files.get(contactId) || Promise.resolve()).then(tache).catch((e) =>
    console.error(`[tour] ${contactId} : ${e.stack || e.message}`)
  );
  files.set(contactId, suite);
  suite.finally(() => files.get(contactId) === suite && files.delete(contactId));
}

function journalEnvoi(contactId, resultats) {
  const ok = resultats.filter((r) => r.ok).length;
  const echec = resultats.find((r) => !r.ok);
  console.log(`[envoi] ${contactId} : ${ok}/${resultats.length} message(s)` + (echec ? ` | echec : ${echec.erreur}` : ""));
}

async function tour(contactId, message) {
  // Premier message d'un contact (ou après 6 h de silence), qui n'est pas un clic du menu : on lui
  // présente le menu. Une simple salutation s'arrête là ; une vraie question reçoit ensuite sa
  // réponse, puisque le message d'accueil invite à la poser directement.
  if (!sessionExistante(contactId) && !detecterEntree(message)) {
    session(contactId); // la reponse suivante, bouton ou phrase, va au modele
    const r = await envoyerMenu(contactId);
    console.log(`[menu] ${contactId} "${message.slice(0, 60)}" -> menu ${r.ok ? "ok" : "ECHEC : " + r.erreur}`);
    if (estUneSalutation(message)) return;
    await sleep(1500);
  }

  const t0 = Date.now();
  let resultat;
  try {
    resultat = await traiterMessage(contactId, message);
  } catch (e) {
    console.error(`[erreur] ${contactId} "${message.slice(0, 60)}" : ${e.stack || e.message}`);
    // Le client attend une réponse : sans cet envoi, la conversation reste muette.
    await envoyerTexte(contactId, "Désolé, j'ai eu un souci technique. Pouvez-vous reformuler ?");
    return;
  }
  const { reponse, sortants, etape, tours } = resultat;
  console.log(
    `[${new Date().toISOString()}] ${contactId} t${tours} "${message.slice(0, 60)}" ` +
      `-> ${etape} (${((Date.now() - t0) / 1000).toFixed(1)}s)` +
      (sortants.length ? ` +${sortants.length} sortant(s)` : "")
  );

  // Un rappel demandé : l'épingle d'abord, puis le message final avec le bouton « Reprendre
  // l'échange », EN DERNIER, puisque c'est lui qui appelle la suite.
  if (sortants.some((m) => m.type === "rappel")) {
    const avant = sortants.filter((m) => m.type !== "rappel");
    if (avant.length) journalEnvoi(contactId, await envoyerSortants(contactId, avant));
    if (reponse) journalEnvoi(contactId, [await envoyerAvecReprise(contactId, reponse)]);
    await finaliserRappel(contactId);
    return;
  }
  const messages = [...(reponse ? [{ type: "texte", texte: reponse }] : []), ...sortants];
  if (messages.length) journalEnvoi(contactId, await envoyerSortants(contactId, messages));
}

const serveur = http.createServer(async (req, res) => {
  if (req.method === "GET" && req.url === "/health") {
    return repondre(res, 200, { ok: true, sessions: nombreSessions(), envois: mbaActif });
  }
  if (req.method !== "POST" || !req.url.startsWith("/webhook")) {
    return repondre(res, 404, { error: "not found" });
  }

  let brut;
  try {
    brut = await lireCorps(req);
  } catch {
    return repondre(res, 413, { error: "corps trop volumineux" });
  }
  // La signature d'abord : rien n'est lu d'un corps non signé.
  if (!signatureValide(SECRET, req.headers, brut)) {
    return repondre(res, 401, { error: "signature invalide" });
  }
  let lu;
  try {
    lu = schemaEvenement.safeParse(JSON.parse(brut));
  } catch {
    return repondre(res, 400, { error: "JSON invalide" });
  }
  if (!lu.success) return repondre(res, 400, { error: "evenement illisible" });
  const evenement = lu.data;

  repondre(res, 200, { ok: true });

  if (evenement.type !== "conversation.needs_reply") return;
  if (!premiereFois(evenement.id)) return;

  const d = evenement.data || {};
  const contactId = d.contact?.id || null;
  const message = String(d.text || d.transcription || "").trim();
  if (!contactId) return console.warn(`[webhook] ${evenement.id} : sans contact, ignore`);

  // Un formulaire renvoyé : traité par le code, sans le modèle.
  if (d.form_response) {
    return enFile(contactId, async () => {
      const traite = d.form_response.formulaire === "rdv"
        ? await traiterReponseRdv(contactId, d.form_response)
        : await traiterReponseSav(contactId, d.form_response);
      if (!traite) {
        await envoyerTexte(contactId, "Merci, c'est bien reçu.");
      }
    });
  }
  // « Reprendre l'échange », sous le dernier message d'un parcours : le bot se remet à l'écoute,
  // sans le modèle et sans renvoyer le menu, même si la conversation a été oubliée entre-temps.
  if (normaliser(message) === normaliser(BOUTON_REPRENDRE)) {
    return enFile(contactId, async () => {
      if (!sessionExistante(contactId)) session(contactId);
      // Sans le menu, le client doit savoir ce qu'il peut demander.
      const r = await envoyerTexte(
        contactId,
        "Avec plaisir ! Je peux vous présenter nos modèles et nos offres, vous envoyer des photos, ou répondre à vos questions sur un véhicule. Que souhaitez-vous découvrir ?"
      );
      console.log(`[reprise] ${contactId} -> ${r.ok ? "ok" : "ECHEC : " + r.erreur}`);
    });
  }
  // Le bouton « Service après-vente » du menu : le formulaire part directement.
  if (formulaireSavDisponible && normaliser(message) === NORME_SAV) {
    return enFile(contactId, async () => {
      const r = await envoyerFormulaireSav(contactId);
      console.log(`[sav] ${contactId} bouton du menu -> formulaire ${r.ok ? "ok" : "ECHEC : " + r.erreur}`);
    });
  }
  if (!message) {
    // Une image, un sticker : le bot ne lit que le texte (et les vocaux, transcrits).
    return enFile(contactId, () =>
      envoyerTexte(contactId, "Je ne sais lire que les messages écrits ou vocaux. Pouvez-vous me l'écrire ?")
    );
  }
  enFile(contactId, () => tour(contactId, message));
});

// Au boot du VPS, le bridge Docker peut ne pas être prêt quand PM2 lance le service.
// Sans ce retry, le process crashe et PM2 enchaîne les redémarrages.
function ecouter(essai = 0) {
  const surErreur = (err) => {
    if (err.code === "EADDRNOTAVAIL" && essai < 20) {
      console.log(`[boot] ${HOST}:${PORT} indisponible (${err.code}), nouvel essai ${essai + 1}/20`);
      setTimeout(() => ecouter(essai + 1), 2000);
    } else {
      console.error("[boot] echec definitif :", err);
      process.exit(1);
    }
  };
  serveur.once("error", surErreur);
  serveur.listen(PORT, HOST, () => {
    serveur.off("error", surErreur);
    console.log(
      `Bot Hyundai a l'ecoute sur ${HOST}:${PORT}` + (mbaActif ? "" : " (envois DESACTIVES : MBA_API_KEY absent)")
    );
  });
}

setInterval(() => {
  const n = purger();
  if (n) console.log(`[purge] ${n} session(s) expiree(s)`);
  const limite = Date.now() - DEJA_VUS_MS;
  for (const [id, t] of dejaVus) if (t < limite) dejaVus.delete(id);
}, 30 * 60 * 1000).unref();

ecouter();
