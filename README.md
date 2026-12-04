# Watch Party pour Jellyfin

Créez une séance à partir d’un film, d’un épisode ou d’une vidéo de votre bibliothèque. L’hôte contrôle la lecture, la pause, le déplacement et l’arrêt pour tout le groupe. Chaque invité reçoit son propre flux Jellyfin et peut régler le son ou passer en plein écran sur son appareil.

## Installation

1. Téléchargez l’archive correspondant à votre serveur Jellyfin **12.4.0** ou **10.11.11**. [Dernière version de Watch Party](https://github.com/DimitriTimoz/jellyfin-watch-party/releases/latest)
2. Extrayez `Jellyfin.Plugin.WatchParty.dll` et `meta.json` dans le dossier `plugins/WatchParty_1.0.0.0/` des données Jellyfin. Avec l’image Docker officielle, ce dossier est généralement `/config/plugins/WatchParty_1.0.0.0/` à l’intérieur du conteneur.
3. Redémarrez Jellyfin. **Watch Party** apparaît dans les plugins installés.
4. Ouvrez `https://votre-serveur/WatchParty/` dans un navigateur. Si Jellyfin est servi sous un préfixe, conservez-le dans l’adresse, par exemple `https://votre-serveur/jellyfin/WatchParty/`.

## Inviter des amis

Connectez-vous, choisissez une vidéo et copiez le lien de la séance depuis la page. Pour recevoir un lien utilisable à distance, ouvrez la page avec l’adresse Jellyfin que vos invités utilisent. Chaque invité doit pouvoir joindre le serveur, se connecter à son compte Jellyfin et avoir accès à la vidéo. Certains navigateurs demandent à l’invité de cliquer sur **Activer la lecture** lorsque l’hôte lance la vidéo.

Le lien reste utilisable pendant 12 heures, jusqu’à ce que l’hôte termine la séance ou que le serveur redémarre. Les commandes de l’hôte sont liées à la session Jellyfin qui a créé la séance. Un rechargement du même onglet conserve les commandes.

La lecture se fait dans le lecteur web du plugin. Les fichiers MP4 compatibles sont lus directement. Pour les autres fichiers pris en charge, Jellyfin prépare un flux HLS selon les permissions de lecture et de transcodage de chaque compte.

## Compiler les archives

Avec Node.js, npm, le SDK .NET 10 et `zip` installés, exécutez les commandes suivantes à la racine du dépôt.

```sh
./package-plugin.sh 12.4.0
./package-plugin.sh 10.11.11
```

Les archives sont générées dans `dist/`. Le lecteur HLS est embarqué dans la DLL et servi par Jellyfin.
