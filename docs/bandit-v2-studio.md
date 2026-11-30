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

Studio cherche les montées de signal communes à **Musique** et **Bruitages**. Il compare aussi **Musique** à son propre contexte pour repérer les effets qu’on entend peu ou pas dans **Bruitages**. Il propose des attaques atypiques et certains passages plus longs, comme un grondement ou une texture d’applaudissements. Pour les attaques repérées dans **Musique** seule, il écarte certaines répétitions régulières et certaines attaques dominées par les harmoniques présentes dans le voisinage. Les sons fortement périodiques restent proposés à l’écoute lorsqu’ils ressortent de leur contexte. Une attaque instrumentale isolée peut encore être signalée. Un effet faible, régulier ou présent presque tout le long du clip peut passer inaperçu.

Le reclassement s’applique aux pistes Bandit encore alignées et à leurs clips entiers, sans étirement ni transposition. Il déplace tout le signal sélectionné sur la piste source, y compris d’autres sons qui y seraient présents. Pour un effet très mélangé, commencez par une plage courte et comparez à l’original. Les résultats restent estimés. [Étude #472](https://github.com/azerothl/song-maker/issues/472)

## Essais sur des extraits de film et de podcast

Sur six extraits de trois films, nous avons utilisé les pistes de production pour transférer le signal des bruitages vers **Musique** autour de chacun des 18 repères, en gardant les autres effets dans **Bruitages**. La nouvelle version propose une plage couvrant 13 des 18 repères, contre 0 auparavant. Avec la piste entière des bruitages placée dans **Musique**, elle en couvre 8 sur 18. Sur les six pistes de musique seules, elle produit 10 suggestions à tort. Les suggestions de la version précédente ont été conservées sur les sorties Bandit originales testées. [CineAudioDB](https://huggingface.co/datasets/disco-eth/cineaudiodb)

Dans le podcast, la nouvelle version couvre 3 des 5 repères quand on transfère les sorties **Bruitages** vers **Musique**. Elle retrouve le premier passage d’applaudissements, la transition et le passage de portière. Les sorties Bandit d’origine des extraits d’applaudissements isolés et de portière donnent zéro suggestion. Sur un autre extrait d’origine, le nouveau repérage ajoute une plage de 23,0 à 25,4 s dans le clip autour du grondement annoté, dont les basses étaient presque entièrement dans **Musique**. Ce dernier repère s’appuie sur le mix publié et son script. [Witching Hour](https://podcastle.org/2021/10/30/witching-hour/)

En rejouant les mêmes extraits avec le filtre tonal, les six pistes témoins de musique seule passent de **10 à 5 fausses alertes**. Tous les repères précédemment couverts le restent sur ce corpus, en comparant chaque repère individuellement. Les résultats restent à 13 sur 18 pour le transfert local d’un effet de film, à 8 sur 18 pour le transfert de toute la piste et à 3 sur 5 pour les transferts du podcast. La plage du grondement demeure à 23,0–25,4 s sur la sortie Bandit d’origine. [Version de référence](https://github.com/azerothl/song-maker/pull/476)

Un essai séparé examine d’autres scènes et épisodes où le rythme est plus présent. [Validation sur de nouveaux extraits à musique rythmée](bandit-v2-rhythmic-validation.md)
