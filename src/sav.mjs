// Le retour du formulaire SAV (flows/sav.json) : remercier le client, trouver la concession la plus
// proche de son code postal, et écrire le récapitulatif sur sa fiche pour le service après-vente.
//
// Les réponses sont saisies par le contact : validées par Zod avant tout usage, bornées, jamais
// passées au modèle. Tout est composé par le code.
import { z } from "zod";
import { env } from "./env.mjs";
import { concessionsProches } from "./concessions.mjs";
import { envoyerTexte, envoyerLieu, ecrireFiche } from "./mba.mjs";

const CHAMP_RECAP_SAV = env.MBA_CHAMP_RECAP_SAV || "recap_sav";

const texte = (max) => z.string().trim().max(max);

export const schemaReponseSav = z.object({
  formulaire: z.literal("sav"),
  motif: texte(40),
  nom: texte(200),
  modele: texte(200),
  immatriculation: texte(40),
  // Champ facultatif du formulaire : absent, vide, ou un nombre selon la version de WhatsApp.
  kilometrage: z.union([texte(20), z.number()]).optional(),
  description: texte(2000),
  code_postal: texte(10),
  creneau: texte(40),
});

const MOTIFS = {
  panne: "Panne ou voyant",
  garantie: "Garantie",
  entretien: "Entretien, révision",
  carrosserie: "Carrosserie ou sinistre",
  rappel: "Campagne de rappel",
  autre: "Autre demande",
};
const CRENEAUX = { matin: "le matin", apres_midi: "l'après-midi", indifferent: "dès que possible" };

/** Le récapitulatif lu par le service après-vente sur la fiche du contact. Pur, testable. */
export function recapitulatifSav(r, concession) {
  const km = r.kilometrage === undefined || r.kilometrage === "" ? "non précisé" : `${r.kilometrage} km`;
  return [
    `DEMANDE SAV : ${MOTIFS[r.motif] || r.motif}`,
    "",
    `Client : ${r.nom}`,
    `Véhicule : ${r.modele}, immatriculé ${r.immatriculation}, ${km}`,
    `Rappel souhaité : ${CRENEAUX[r.creneau] || r.creneau}`,
    concession
      ? `Concession : ${concession.nom}, ${concession.adresse}, ${concession.code_postal} ${concession.commune} (à ${concession.distance_km} km)`
      : `Concession : aucune à moins de 150 km du code postal ${r.code_postal}`,
    "",
    "Description du client :",
    r.description,
  ].join("\n");
}

/** @returns {Promise<boolean>} false si la réponse n'est pas celle du formulaire SAV. */
export async function traiterReponseSav(contactId, brute) {
  const lu = schemaReponseSav.safeParse(brute);
  if (!lu.success) {
    console.warn(`[sav] ${contactId} : reponse de formulaire illisible (${lu.error.issues[0]?.path.join(".")})`);
    return false;
  }
  const r = lu.data;
  // Garde-fou du projet : jamais une concession au-delà de 150 km (concessionsProches le porte).
  const proches = await concessionsProches(r.code_postal, 1).catch(() => null);
  const concession = proches && !proches.trop_loin ? proches.resultats[0] : null;

  const quand = CRENEAUX[r.creneau] || "très vite";
  const merci = concession
    ? `Merci ${r.nom}, votre demande est bien enregistrée. Le service après-vente de ${concession.nom} vous recontacte ${quand}.`
    : `Merci ${r.nom}, votre demande est bien enregistrée. Le service après-vente Hyundai vous recontacte ${quand}.`;

  const envoi = await envoyerTexte(contactId, merci);
  const lieu = concession ? await envoyerLieu(contactId, concession) : { ok: true };
  const fiche = await ecrireFiche(contactId, { [CHAMP_RECAP_SAV]: recapitulatifSav(r, concession) });
  console.log(
    `[sav] ${contactId} motif=${r.motif} concession="${concession?.nom || "-"}" -> ` +
      `merci ${envoi.ok ? "ok" : "ECHEC"}, lieu ${lieu.ok ? "ok" : "ECHEC"}, fiche ${fiche.ok ? "ok" : "ECHEC : " + fiche.erreur}`
  );
  return true;
}
