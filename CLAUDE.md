# CLAUDE.md - Bot IA Hyundai

Bot conversationnel WhatsApp pour Hyundai France : il conseille un véhicule à partir
du besoin réel du client, puis qualifie le lead et l'oriente vers la concession la
plus proche pour un test drive.

Branché sur **messagingme-mba**, espace **MM Hyundai** (numéro +44 1259 797376), en mode
« Mon application répond ». L'ancien branchement (messagingme.app, workspace 148907, flow
`f265919`) n'est plus servi par ce code depuis le 2026-11-27.

## Commandes

```bash
npm run scrape:pages        # récupère les pages modèles de hyundai.fr -> data/raw/ (vider data/raw avant : un modèle retiré du site y resterait)
npm run scrape:concessions  # 188 concessions + géocodage -> data/concessions.json
npm run scrape:extract      # structure les caractéristiques via le LLM -> data/vehicules.json
npm start                   # serveur webhook (port 8150)
```

## Documentation

- [documentation.md](documentation.md) : architecture, API, données, déploiement
- [features.md](features.md) : ce que fait le bot, vu côté utilisateur
- [wip.md](wip.md) : ce qui est en cours
- [todo.md](todo.md) : backlog

## Règles propres au projet

- **Les identifiants de l'espace sont pilotés par `.env`** (clé d'API, secret de
  signature, clé du champ du récapitulatif), jamais en dur dans le code.
- **Une réponse acceptée par l'API ne prouve pas une livraison.** La preuve est le
  téléphone du destinataire, ou le statut du message (`get_message_status` côté
  messagingme-mba).
- **Le bot n'énonce jamais une donnée vérifiable qu'il n'a pas** (finitions, mensualité de location).
  Il renvoie vers la concession. Un chiffre inventé se vérifie en une minute côté client.
- **Ne jamais proposer une concession au delà de 150 km.** Le réseau ne couvre que la
  métropole, sans ce garde-fou un client des DOM se voit proposer la Corse.
