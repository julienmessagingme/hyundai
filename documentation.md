# Documentation technique

## Architecture

```
WhatsApp  <->  messagingme-mba (espace MM Hyundai)  <->  ce serveur (VPS)  <->  Vercel AI Gateway
                                                              |
                                                        data/*.json
```

L'espace est en mode « Mon application répond » : pour chaque message que personne ne
tient, messagingme-mba envoie l'événement signé `conversation.needs_reply` à notre
webhook. Le serveur acquitte en 200 immédiatement puis traite en tâche de fond : appel
LLM avec tool calling, puis envoi de chaque message par l'API publique.

## Stack

- Node 22, ESM, zéro framework (serveur `node:http` natif)
- SDK `openai` pointé sur Vercel AI Gateway (compatible OpenAI)
- Modèle : `google/gemini-3-flash` (reasoning + tool use, 1M de contexte)
- Aucune base de données : le catalogue tient en JSON chargé en mémoire

### Pourquoi pas de base de données

Moins de vingt véhicules et 188 concessions. Le catalogue condensé tient dans le prompt système
(~2500 tokens, mis en cache implicite), donc le modèle voit tout le catalogue à chaque
tour. C'est plus fiable qu'une recherche vectorielle sur si peu d'items et cela supprime une
infrastructure entière. Les leads partent en JSONL append-only.

## API messagingme-mba

Base `https://api.messagingme.app`, auth `Authorization: Bearer <MBA_API_KEY>` (clé de
l'espace, droits `sends:create` et `contacts:write`). Documentation de référence : le
dépôt `messagingme-mba` (`src/api/message-meta.ts` pour les bornes de Meta).

| Besoin | Méthode et chemin | Corps |
|---|---|---|
| Envoyer un message | `POST /v1/messages` | `{contactId, type, <type>: {...}}`, l'objet message de Meta |
| Écrire le récapitulatif d'un RDV | `PATCH /v1/contacts/{contactId}` | `{fields: {recap_rdv: "..."}}` |

Le contact est désigné par l'identifiant de sa fiche (`data.contact.id` de l'événement),
qui sert aussi de clé de session. En mode application, ces réponses ne comptent pas dans
le quota quotidien d'envois de l'API, seul le plafond par minute s'applique.

### Ce que le bot envoie (`src/mba.mjs`)

| Sortant | Message WhatsApp |
|---|---|
| texte du modèle | `text` |
| carte véhicule | `interactive` `cta_url` : photo en en-tête, nom et argumentaire, bouton « Voir le modèle » |
| photo | `image` |
| lieu | `location` : l'épingle de la concession |
| boutons | `interactive` `button` : « Un conseiller » / « Réserver un essai » |
| formulaire RDV | `interactive` `flow` : le WhatsApp Flow `MBA_FLOW_RDV_ID`, écran `RDV`, jeton `rdv`, ouvert avec ses données |
| menu | `interactive` `button` : « Véhicule neuf », « Véhicule LOA », « Service après-vente » |
| formulaire SAV | `interactive` `flow` : le WhatsApp Flow `MBA_FLOW_SAV_ID`, écran `SAV`, jeton `sav` |

Le titre d'un bouton touché revient comme texte du message suivant : c'est ce que lit
`detecterEntree` pour redémarrer un parcours.

Les envois sont espacés (`MBA_MSG_GAP_MS`, et `MBA_DELAI_APRES_TEXTE_MS` après un texte)
pour que WhatsApp respecte l'ordre : une image met plus de temps à s'afficher qu'un texte.

## Données

### `data/concessions.json` (versionné, 188 entrées)

Construit par `scrape/concessions.mjs`. La page liste de hyundai.fr est du HTML
statique et porte un lien par point de vente ; les fiches détaillées, elles, sont
vides en HTML (widget Uberall chargé en JS). On reconstruit donc l'adresse depuis
l'URL et on la géocode via `api-adresse.data.gouv.fr` (service public, gratuit, sans
clé), qui rend lat/long et code postal.

Qualité obtenue : 186 géocodages au niveau adresse, 2 au niveau commune, 0 sans code
postal.

`src/concessions.mjs` expose `concessionsProches(codePostal, nb)` : distance
haversine sur les 188 points, tri croissant. Au delà de `DISTANCE_MAX_KM` (150), la
réponse porte `trop_loin: true` et aucune concession n'est proposée.

### `data/raw/*.json` (non versionné, une fiche par modèle du site)

Construit par `scrape/fetch-pages.mjs`. Pour chaque modèle : JSON-LD `Product` (nom,
description officielle, prix, image principale), `FAQPage` (jusqu'à 8 questions
réponses officielles Hyundai), photos CDN, vidéos, et le texte visible de la page.

Deux pièges rencontrés et traités :

- **Nom de fichier CDN.** Le CDN mélange les séparateurs (`IONIQ_5`, `IONIQ-5`,
  `INSTER`) et les noms produits contiennent la motorisation (`TUCSON Hybrid`) que les
  fichiers n'ont pas. D'où une clé normalisée en alphanumérique, puis dégressive : on
  retire un mot à la fois jusqu'à obtenir assez de photos. Cela garde `IONIQ 5`
  spécifique tout en faisant matcher `TUCSON Hybrid` sur `Hyundai_TUCSON_2024`.
- **Frames de configurateur.** Les pages Tucson et Santa Fe portent 300+ images
  nommées par code châssis interne (`HHME_NX4_PHEV_360_EXT_...`) : ce sont les vues de
  la rotation 360, inutiles sur WhatsApp. Le filtre par nom commercial les écarte, ce
  qui est le comportement voulu.

Un modèle sans image principale dans son JSON-LD prend la première vue extérieure de sa
galerie (`extract.mjs`).

**Rafraîchir le catalogue** : vider `data/raw`, puis `scrape:pages`, `scrape:extract` et
`scrape/completer.mjs`. L'extraction varie d'une passe à l'autre : comparer l'ancien et le
nouveau `vehicules.json` champ par champ, et ne remettre une valeur perdue que si la page
actuelle la porte encore.

## Déploiement

VPS OVH, même moule qu'odalys : PM2, bind sur `172.18.0.1:8150` (gateway Docker
`mcp-robot_default`), NPM `hyundai.messagingme.app` avec path routing sur `/webhook`
et `/health`.

```bash
cd /home/ubuntu/hyundai && git pull && npm install && pm2 restart hyundai --update-env
```

## Variables d'environnement

Voir `.env.example`. Les secrets (clé gateway, clé d'API de l'espace, secret de signature
du webhook) vivent uniquement dans le `.env` du VPS, jamais dans le dépôt.

## Contrat du webhook

```
POST https://hyundai.messagingme.app/webhook
webhook-id / webhook-timestamp / webhook-signature   (Standard Webhooks)
```

- **Signature vérifiée avant toute lecture du corps** (`signatureValide`) : HMAC-SHA256
  de `id.horodatage.corps` avec le secret `whsec_` de l'adresse, horodatage à plus ou
  moins 5 minutes. Faux : `401`.
- Seul `conversation.needs_reply` est traité ; tout autre type (dont `test`) est acquitté
  et ignoré.
- **Dédoublonnage** sur l'identifiant d'événement, en mémoire pendant 25 h :
  messagingme-mba réessaie pendant 24 h tant qu'il n'a pas reçu de 2xx en 10 s.
- **Un tour à la fois par contact** : deux messages rapprochés sont traités l'un après
  l'autre.
- Premier message d'un contact sans session (ou après 6 h de silence) qui n'est pas un
  bouton du menu : le bot envoie le menu, sans appel au modèle.
- Message sans texte (image, sticker) : le bot demande de l'écrire. Un vocal arrive
  transcrit.

### Sortie vers la concession : conseiller ou essai

Tenue par le CODE (`orienter`, `localiser`, `conclure` dans `src/agent.mjs`), le modèle ne fait
que dire ce que veut le client (outil `orienter_vers_concession`). Un clic sur « Un
conseiller » ou « Réserver un essai », et le code postal attendu à l'étape `localisation`,
sont traités sans appel au modèle : mesuré le 2026-11-27, le modèle repartait sur la
découverte au lieu de demander le code postal.

- `enregistrer_qualification` (intéressé) ou un client qui veut avancer sans choisir : les
  deux boutons. Code postal reçu sans choix fait : épingle puis les deux boutons.
- **Conseiller** : épingle, « Un conseiller de X vous rappelle », puis `finaliserRappel`
  (`src/rdv.mjs`) écrit le récapitulatif dans `recap_rdv`. Le message final porte le bouton
  « Reprendre l'échange » (`BOUTON_REPRENDRE`), dont le clic remet le bot à l'écoute sans le modèle.
- **Essai** : épingle et le Flow `flows/rdv.json`, ouvert avec `donneesFormulaireRdv` :
  concession, liste des véhicules conseillables avec celui du client pré-sélectionné
  (`init-value`), calendrier de J+1 à J+30, dimanches exclus (fuseau Europe/Paris). Les
  clés de ces données doivent rester celles du `data` de l'écran `RDV`. Le retour
  (`formulaire: "rdv"`) passe par `traiterReponseRdv` : Zod, confirmation composée par le
  code avec le bouton « Reprendre l'échange », récapitulatif sur la fiche. Le jeton du
  formulaire (`rdv:<id de la concession>`) revient avec la réponse : la concession est
  retrouvée même si la session a été perdue (redémarrage du bot). Sans `MBA_FLOW_RDV_ID`, un
  essai devient un rappel.
- Hors zone (aucune concession à moins de 150 km) : rappel par « un conseiller Hyundai »,
  sans concession nommée ni épingle.

Les créneaux du formulaire sont des souhaits : aucun agenda de concession n'est consulté.

### Formulaire SAV

Le WhatsApp Flow `flows/sav.json`, publié dans le WhatsApp Manager du numéro, s'ouvre de deux
façons : le bouton « Service après-vente » du menu (sans le modèle), ou l'outil
`ouvrir_formulaire_sav` quand le client parle d'un véhicule qu'il possède déjà. Sa réponse
revient dans `form_response` de `conversation.needs_reply` (champ de messagingme-mba depuis
le commit `25605b4c0`), avec `formulaire: "sav"` posé par l'action finale du Flow.
`src/sav.mjs` la valide (Zod), remercie le client en nommant la concession la plus proche de
son code postal, envoie son épingle et écrit le récapitulatif dans le champ `recap_sav` de
la fiche. Rien ne passe par le modèle. Sans `MBA_FLOW_SAV_ID`, l'outil renvoie vers la
concession.

Une réponse de plus de 2 000 caractères arrive avec `form_response: null` (borne de
messagingme-mba) : le bot répond alors « Merci, c'est bien reçu » sans rien enregistrer.

L'événement entrant est lu par Zod (`schemaEvenement`, `src/server.mjs`) après la signature.

### Réglage de l'espace

Adresse de webhooks sortants `hyundai.messagingme.app/webhook`, désignée dans « Qui
répond au client » en mode application (`set_default_responder`). Sans réponse du bot,
messagingme-mba n'a aucun repli : le client n'a rien.

## Deploiement effectue

| Element | Valeur |
|---|---|
| Chemin VPS | `/home/ubuntu/hyundai` |
| Process | PM2 `hyundai` (Node 22.23.1) |
| Bind | `172.18.0.1:8150` (gateway Docker `mcp-robot_default`) |
| Proxy NPM | host id 23, `hyundai.messagingme.app` vers `172.18.0.1:8150` |
| Depot | `github.com/julienmessagingme/hyundai` (public, sans secret) |

```bash
cd /home/ubuntu/hyundai && git pull && npm install --omit=dev && pm2 restart hyundai --update-env
```

Le `.env` du VPS n'est jamais commite (chmod 600). Le bot bind sur la gateway Docker
et non sur `0.0.0.0` : le port n'est pas joignable depuis l'exterieur, seul NPM y
accede.
