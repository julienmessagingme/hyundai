// La fin du parcours vers la concession : une demande de rappel, ou le retour du formulaire de
// réservation d'essai (flows/rdv.json). Dans les deux cas, le récapitulatif s'écrit sur la fiche du
// contact (le conseiller le lit dans le mini-CRM). Le message final porte le bouton « Reprendre
// l'échange » plutôt que de renvoyer le menu de démarrage.
//
// Les réponses du formulaire sont saisies par le contact : validées par Zod, jamais passées au modèle.
import { z } from "zod";
import { env } from "./env.mjs";
import { genererRecapitulatif, messageConfirmation } from "./agent.mjs";
import { vehiculeParSlug } from "./catalogue.mjs";
import { toutesLesConcessions } from "./concessions.mjs";
import { session, sessionExistante, ETAPES } from "./parcours.mjs";
import { envoyerAvecReprise, ecrireFiche } from "./mba.mjs";

const CHAMP_RECAP = env.MBA_CHAMP_RECAP || "recap_rdv";

export const schemaReponseRdv = z.object({
  formulaire: z.literal("rdv"),
  // « rdv:<id de la concession> », posé à l'ouverture du formulaire (src/agent.mjs, conclure).
  flow_token: z.string().max(200).optional(),
  vehicule: z.string().trim().max(60),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  creneau: z.string().regex(/^\d{2}:\d{2}$/),
  prenom: z.string().trim().min(1).max(100),
  nom: z.string().trim().min(1).max(100),
});

/** « 2026-12-05 » -> « samedi 5 décembre ». */
export function dateLisible(iso) {
  return new Date(`${iso}T12:00:00Z`).toLocaleDateString("fr-FR", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  });
}

/** La concession portée par le jeton du formulaire, ou null. */
export function concessionDuJeton(jeton) {
  const id = /^rdv:([\w-]{1,40})$/.exec(String(jeton || ""))?.[1];
  return id ? toutesLesConcessions.find((c) => c.id === id) || null : null;
}

async function ecrireRecap(contactId, etiquette) {
  const r = await genererRecapitulatif(contactId);
  const fiche = r ? await ecrireFiche(contactId, { [CHAMP_RECAP]: r.contenu }) : { ok: false, erreur: "sans conversation" };
  console.log(`[${etiquette}] ${contactId} -> fiche ${fiche.ok ? "ok" : "ECHEC : " + fiche.erreur}`);
}

/** Après la demande de rappel (le message « un conseiller vous rappelle » est déjà parti). */
export const finaliserRappel = (contactId) => ecrireRecap(contactId, "rappel");

/** @returns {Promise<boolean>} false si la réponse n'est pas celle du formulaire de réservation. */
export async function traiterReponseRdv(contactId, brute) {
  const lu = schemaReponseRdv.safeParse(brute);
  if (!lu.success) {
    console.warn(`[rdv] ${contactId} : reponse de formulaire illisible (${lu.error.issues[0]?.path.join(".")})`);
    return false;
  }
  const r = lu.data;
  // La session porte l'échange ; perdue (redémarrage, 6 h), on en ouvre une, et la concession
  // revient par le jeton du formulaire.
  const s = sessionExistante(contactId) || session(contactId);
  if (!s.concession) s.concession = concessionDuJeton(r.flow_token);
  if (vehiculeParSlug(r.vehicule)) s.vehicule_essai = r.vehicule;
  s.nom_client = `${r.prenom} ${r.nom}`;
  s.rdv_date = dateLisible(r.date);
  s.rdv_creneau = r.creneau.replace(":00", " h").replace(":", " h ");
  s.intention = "essai";
  s.etape = ETAPES.TERMINE;

  const confirmation = await envoyerAvecReprise(contactId, messageConfirmation(s));
  console.log(
    `[rdv] ${contactId} ${r.vehicule} le ${r.date} a ${r.creneau} chez "${s.concession?.nom || "-"}" -> confirmation ${confirmation.ok ? "ok" : "ECHEC"}`
  );
  await ecrireRecap(contactId, "rdv");
  return true;
}
