# Fonctionnalités

> Vue côté utilisateur. Aucun détail technique ici.

## Le parcours du client

Au premier message, le bot présente un menu avec la photo d'un Tucson et trois boutons :
véhicule neuf, LOA ou service après-vente. Le client touche celui qui correspond à ce qu'il
cherche, ou pose directement sa question : une simple salutation n'obtient que le menu, une
vraie question reçoit en plus sa réponse.

1. **Cadrage.** Le bot annonce qu'il est là pour comprendre le besoin avant de
   proposer, et demande l'accord du client.
2. **Découverte.** Quelques questions, pas un questionnaire : la composition du foyer
   et l'usage réel de la voiture, puis la sensibilité à l'impact carbone, qui permet
   de trancher entre hybride et 100 % électrique.
3. **Proposition.** Deux véhicules, choisis pour de vrai selon les réponses. Chacun
   arrive avec sa photo, son nom, un argumentaire court et un bouton vers sa page
   Hyundai.
4. **Argumentation.** Le client peut challenger, comparer, demander des précisions.
   Le bot répond avec les caractéristiques réelles et les questions réponses
   officielles Hyundai.
5. **Bascule.** Le bot propose de découvrir le véhicule en vrai ou de faire un test
   drive.
6. **Qualification.** Si le client accroche, le bot situe son projet dans le temps
   (imminent ou découverte à plus de six mois). C'est l'information qui vaut le lead.
7. **Le choix.** Deux boutons : « Un conseiller » ou « Réserver un essai ». Le client peut
   aussi l'écrire en toutes lettres (« je veux être rappelé »).
8. **Un conseiller.** Le bot demande le code postal, envoie l'épingle de la concession la
   plus proche et confirme qu'un conseiller de cette concession le rappelle.
9. **Un essai.** Après le code postal et l'épingle, le client reçoit un formulaire
   WhatsApp déjà rempli : la concession, le véhicule vers lequel il penchait (modifiable
   dans la liste de tous les modèles), un calendrier de demain à un mois sans les
   dimanches. Il choisit le jour, l'heure, et donne son prénom et son nom. Le bot confirme
   en reprenant le véhicule, le jour, l'heure et la concession.
10. **Sortie.** Dans les deux cas, le récapitulatif de l'échange, prêt pour le vendeur,
   s'écrit sur la fiche du contact. Le dernier message porte un bouton « Reprendre
   l'échange » pour continuer la conversation, sans repasser par le menu. Les créneaux sont des souhaits :
   la concession rappelle pour confirmer.

Le parcours ne redémarre que sur un vrai clic de bouton. Une question qui contient le
mot « LOA » au milieu d'une phrase ne remet pas la conversation à zéro.

## Le service après-vente

Un client qui parle d'un véhicule qu'il a déjà (panne, voyant, garantie, entretien,
rappel, sinistre), ou qui touche « Service après-vente » dans le menu, reçoit un court
formulaire WhatsApp : objet de la demande, nom, modèle, immatriculation, kilométrage,
description, code postal et moment de rappel. À l'envoi, le bot lui envoie l'adresse de la
concession la plus proche, puis le remercie en la nommant, avec un bouton « Reprendre
l'échange » pour continuer la conversation. La demande s'écrit sur sa fiche pour le service
après-vente. Le bot ne tente aucun diagnostic.

## Ce que le bot sait faire pendant l'échange

**Montrer l'intérieur d'un véhicule.** Quand le client demande à voir l'habitacle, le
coffre, le tableau de bord ou simplement plus de photos, le bot en envoie trois, une
par une. Il retient ce qu'il a déjà montré : s'il en redemande, il en reçoit des
nouvelles, pas les mêmes.

**Parler des finitions.** Pour les modèles dont Hyundai publie les versions, le bot
les nomme et dit ce que chacune apporte par rapport à la précédente, en équipements
concrets (« la Calligraphy ajoute la sellerie cuir Nappa, les sièges multi-confort et
la boîte à gants avec désinfection UV-C »). Il répond aussi à une question ciblée du
type « la Intuitive a la caméra de recul ? ».

**Répondre sans inventer.** Sur trois sujets où le client peut vérifier en une minute,
le bot se tait plutôt que de deviner : les finitions d'un modèle dont il n'a pas la
liste, les mensualités de location que Hyundai ne publie pas, et la confusion entre
hybride simple et hybride rechargeable. Dans ces cas il renvoie vers la concession.

**Ne jamais demander de données inutiles.** On est sur WhatsApp, le numéro est déjà
connu. Le code postal est la seule information demandée, et uniquement pour trouver
la concession.

## Statut

| Brique | Statut |
|---|---|
| Catalogue véhicules (modèles de hyundai.fr, specs, Q/R officielles), rafraîchi le 2026-11-27 | live |
| Photos extérieures et d'habitacle | live |
| Finitions et leurs équipements | live, couverture partielle |
| Référentiel concessions (188 points, GPS, code postal) | live |
| Parcours conversationnel complet jusqu'au lead | live |
| Cartes véhicule, épingle GPS, retour menu | live |
| Envoi de photos à la demande | live |
| Enregistrement des leads qualifiés | live |

## Limites connues

- **Véhicules d'occasion.** Le catalogue hyundai.fr est du neuf : le menu ne propose pas
  d'entrée occasion.
- **Prise de rendez-vous réelle.** La demande d'essai est enregistrée et résumée, mais
  rien ne réserve un créneau dans l'agenda d'une concession.
- **Finitions.** Tous les modèles n'en publient pas sur leur page. Pour les autres, le
  bot renvoie vers la concession au lieu de deviner.
- **Couverture géographique.** Le réseau ne couvre que la métropole. Au delà de 150 km,
  le bot dit honnêtement qu'il n'a pas de concession à proposer.
