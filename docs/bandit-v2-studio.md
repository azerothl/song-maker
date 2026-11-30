# Tester Bandit v2 dans Studio

Bandit v2 est un prototype local de séparation en dialogues, musique et bruitages. Il traite la portion utilisée d’un clip WAV actif de Studio. Les trois résultats sont ajoutés en sourdine à la position du clip source. Le mix d’origine du passage est conservé pour l’écoute comparée.

## Installation sous Windows

Cette procédure requiert Python 3.12, FFmpeg avec libsoxr accessible par Song Maker et plusieurs gigaoctets libres pour PyTorch et les poids. Utilisez `-PythonExe` si la commande `python` désigne une autre version. Une carte NVIDIA compatible CUDA accélère l’inférence. La variante CPU s’installe en ajoutant `-Cpu` à la commande et peut prendre plusieurs minutes par extrait.

Depuis la racine du dépôt, lancez la commande affichée par l’inspecteur quand vous choisissez Bandit v2. Le paramètre `CacheDir` désigne le cache audio actif de Song Maker.

```powershell
.\scripts\install-bandit-v2.ps1 -CacheDir 'C:\chemin\vers\le\cache'
```

Le téléchargement est effectué à l’installation. Le traitement des clips est local. Le script installe la révision utilisée lors des essais du #472 et vérifie le SHA-256 des poids. Le code amont est sous Apache 2.0 et les poids multilingues sous CC BY-SA 4.0. [Code amont](https://github.com/kwatcharasupat/bandit-v2/tree/d5563d9031e95fdaa3e5a73d5020b9a0df61adb6) · [Poids et licence](https://zenodo.org/records/12701995)

## Séparer, écouter et reclasser

1. Dans Studio, sélectionnez un clip WAV, choisissez **Bandit v2** dans l’inspecteur, puis cliquez sur **Séparer ce clip**.
2. Ouvrez **Écouter et reclasser le passage**. Sous **Bruitages possibles dans la musique**, choisissez un repère pour écouter le passage dans **Musique**. Vous pouvez comparer la même plage avec **Bruitages** et le **Mix original**. Après l’écoute de la plage dans **Musique**, cliquez sur **Reclasser vers Bruitages** ou **Écarter**. **Autres passages** rouvre la liste, et **Ajuster la plage** affiche les réglages manuels.
3. Pour un reclassement manuel, choisissez les bornes dans le clip et les pistes de départ et d’arrivée. Le curseur de Studio peut aussi fixer une borne. Le signal de la plage est retiré de la source et ajouté au signal qui existe déjà dans la destination, avec de courts fondus aux bords. `Ctrl+Z` annule le reclassement.

Studio recherche localement les montées de signal communes à **Musique** et **Bruitages** dans plusieurs bandes de fréquences. Ce repérage peut aussi relever une attaque musicale présente dans les deux pistes. Il peut manquer un bruitage continu ou envoyé entièrement dans **Musique** par Bandit v2.

Le reclassement s’applique aux pistes Bandit encore alignées et à leurs clips entiers, sans étirement ni transposition. Il déplace tout le signal sélectionné sur la piste source, y compris d’autres sons qui y seraient présents. Pour un effet très mélangé, commencez par une plage courte et comparez à l’original. Les résultats restent estimés. [Étude #472](https://github.com/azerothl/song-maker/issues/472)
