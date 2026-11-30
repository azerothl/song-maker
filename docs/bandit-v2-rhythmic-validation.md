# Bandit v2 sur de nouveaux extraits à musique rythmée

Cet essai compare le détecteur de la [PR #476](https://github.com/azerothl/song-maker/pull/476) et le filtre tonal de la [PR #477](https://github.com/azerothl/song-maker/pull/477). Les deux détecteurs ont analysé les mêmes WAV stéréo à 48 kHz. Les séparations ont été produites localement par le moteur Bandit v2 de Studio, sur une RTX 4080 SUPER sous Windows. Les extraits ont été choisis sans consulter les suggestions des détecteurs. [Suivi de l’étude #472](https://github.com/azerothl/song-maker/issues/472)

## Films

Les six scènes de CineAudioDB sont distinctes de celles de l’essai précédent. La sélection combine la périodicité des attaques dans la piste de musique isolée et la présence de transitoires dans la piste de bruitages. Pour chaque scène, trois attaques de bruitage ont été repérées sur la piste de production. La pulsation indiquée est une estimation à partir de la répétition des attaques. Elle peut correspondre à un multiple du tempo. [CineAudioDB](https://huggingface.co/datasets/disco-eth/cineaudiodb)

| Film | Plage d’origine | Pulsation estimée | Repères dans le clip |
| --- | --- | ---: | --- |
| `film_02` | 06:32–06:48 | 111 BPM | 13,16 s · 14,02 s · 15,08 s |
| `film_02` | 08:24–08:40 | 70 BPM | 0,72 s · 9,78 s · 11,76 s |
| `film_03` | 04:56–05:12 | 158 BPM | 8,32 s · 8,90 s · 14,40 s |
| `film_03` | 06:40–06:56 | 158 BPM | 7,46 s · 10,52 s · 11,18 s |
| `film_04` | 00:32–00:48 | 125 BPM | 2,58 s · 3,62 s · 4,38 s |
| `film_04` | 01:04–01:20 | 120 BPM | 2,76 s · 4,50 s · 5,24 s |

| Condition | Mesure | Avant | Avec le filtre tonal |
| --- | --- | ---: | ---: |
| Six pistes de musique seules | Fausses alertes | 11 | 10 |
| Séparation du mix reconstruit | Repères couverts | 6/12 | 6/12 |
| Séparation du mix final publié | Repères couverts | 2/3 | 2/3 |
| Transfert local autour de chaque bruitage | Repères couverts | 2/18 | 2/18 |
| Transfert de toute la piste de bruitages | Repères couverts | 1/18 | 1/18 |

Sur les sorties d’origine, les dénominateurs ne comptent que les repères dont au moins 30 % du signal de référence a été mesuré dans **Musique**. Pour le mix reconstruit, cette mesure compare deux séparations, avec puis sans les bruitages. Pour le mix final, elle estime la contribution à partir des pistes sources et retient les repères dont la contribution reste mesurable après mastering. Les transferts contrôlés utilisent le vrai son de la piste de bruitages. Le transfert local place tout le signal dans **Musique** dans les 530 ms de part et d’autre du repère, avec des fondus de 120 ms au-delà. Un repère de film est couvert si une suggestion contient l’instant annoté.

Les mêmes repères de films sont couverts avant et après filtrage. La suppression sur la musique seule intervient dans `film_02`, 08:24–08:40. Le faible nombre de repères retrouvés après transfert complet montre que les bruitages noyés dans ces accompagnements rythmiques restent difficiles à repérer, dès la version sans filtre tonal.

## Podcasts

L’essai utilise quatre extraits avec des effets décrits dans les scripts officiels de *Twenty Thousand Hertz*. Deux démonstrations musicales de *Song Exploder* servent de témoins. Les repères ont été calés sur les mots voisins et les passages sonores du MP3 distribué par le flux public. L’insertion de publicités peut déplacer les horodatages dans une autre copie. [The Physics of Sound](https://www.20k.org/episodes/sound101) · [From Screams to Serenity](https://www.20k.org/episodes/good-bad-and-irritating) · [Bike Dream](https://songexploder.net/transcripts/rostam-transcript.pdf) · [Get Your Wish](https://songexploder.net/porter-robinson)

| Épisode | Plage dans la copie analysée | Repères ou type de témoin |
| --- | --- | --- |
| *The Physics of Sound* | 00:48–01:12 | Ambiance sous-marine à 00:54,78 · décollage à 00:58,14 |
| *The Physics of Sound* | 06:35–06:52 | Corne de brume à 06:42,10 · sirène de tornade à 06:47,25 |
| *The Physics of Sound* | 06:49–07:11 | Sonnette à 07:02,90 sur la musique du voisin |
| *From Screams to Serenity* | 01:28–01:56 | Sirène de police à 01:34,70 · pleurs à 01:44,05 · aspirateur et ronflement à 01:52,40 |
| *Bike Dream*, Rostam | 14:39–14:57 | Introduction instrumentale du morceau dans l’épisode, pulsation estimée à 120 BPM |
| *Get Your Wish*, Porter Robinson | 10:41,50–10:47,50 | Démonstration de la batterie seule, pulsation estimée à 94 BPM |

| Condition | Mesure | Avant | Avec le filtre tonal |
| --- | --- | ---: | ---: |
| Deux témoins écoutés directement comme musique seule | Fausses alertes | 3 | 3 |
| Les mêmes témoins après séparation Bandit | Fausses alertes | 8 | 8 |
| Sorties Bandit des épisodes publiés | Repères couverts | 3/4 | 3/4 |
| Transfert local de bruitages sur les sorties Bandit | Repères couverts | 2/2 | 2/2 |

Les quatre repères de l’audio publié comptabilisés sont le décollage, la corne de brume, la sirène de tornade et la sonnette. Dans ces fenêtres, au moins 30 % de la forme d’onde dans la bande testée est retrouvée dans **Musique**. Le podcast fournit un mix unique, donc ce pourcentage porte sur la bande du mix autour de l’effet. Le décollage, la corne et la sirène restent proposés par les deux versions. La sonnette échappe aux deux, même si presque tout le signal de sa fenêtre se retrouve dans **Musique**.

Les transferts du podcast portent sur les pleurs et l’aspirateur. La piste **Bruitages** contenait initialement la majorité du signal des fenêtres correspondantes. Son signal a été déplacé vers **Musique** dans ces fenêtres. Un repère de podcast est couvert lorsqu’une suggestion recoupe au moins 200 ms de sa fenêtre annotée. Les propositions sur les quatre sorties Bandit publiées passent de 30 à 27. Les effets hors des fenêtres annotées restent à examiner pour déterminer la nature des trois propositions retirées.

Toutes les fausses alertes des témoins de podcast proviennent de la démonstration de batterie. Après séparation, les huit plages sur cette batterie sont déjà proposées par le détecteur qui compare **Musique** et **Bruitages**. Le filtre tonal cible les attaques signalées par l’analyse de **Musique** seule. [Version du détecteur entre pistes](https://github.com/azerothl/song-maker/pull/475)

Sur l’ensemble des 52 comparaisons, le filtre conserve chaque repère déjà couvert. Il écarte une fausse alerte confirmée sur les nouveaux témoins et laisse des faux positifs sur les percussions. Les deux versions ratent la sonnette et une partie des effets transférés.
