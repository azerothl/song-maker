---
title: Song Maker
description: Song Maker est une application desktop locale pour générer, séparer, éditer et mixer des morceaux.
---

# Song Maker

Song Maker est une application desktop locale pour générer, séparer, éditer et mixer des morceaux. Elle utilise notamment YuE2 pour la génération et HTDemucs pour la séparation.

## Modèles et projets

Un projet correspond à un morceau. La disponibilité des modèles, l’espace disque et les capacités GPU dépendent de la plateforme. Consulter les instructions d’installation avant de télécharger les modèles. Le Studio regroupe les pistes, l’édition et l’export.

## Studio depuis la v0.5.0

Les guides décrivent les nouveaux parcours disponibles depuis la v0.5.0.

- Les pistes MIDI disposent d’un piano roll redimensionnable, d’une édition groupée et de lignes de contrôleurs pour la modulation, le sustain et le pitch bend. Les inserts VST3 de piste sont pris en charge sous Windows. [Guide MIDI et limites de l’horloge audio](https://github.com/azerothl/song-maker/blob/main/docs/midi-instrument.md)
- Bandit v2 est un prototype facultatif pour séparer dialogues, musique et bruitages d’un clip. Studio permet de vérifier et corriger certains passages ambigus après écoute. [Installation et utilisation](https://github.com/azerothl/song-maker/blob/main/docs/bandit-v2-studio.md)
- L’export **Clips horodatés** produit un WAV par clip sélectionné, avec des manifestes JSON et CSV pour les replacer. L’inspecteur permet aussi d’insérer un extrait d’une prise existante dans un clip. [Tutoriel Studio](https://github.com/azerothl/song-maker/blob/main/website/content/docs/fr/mix-export.mdx)

## Sources

- [Présentation et fonctionnalités](https://github.com/azerothl/song-maker/blob/main/README.md)
- [Versions et installateurs](https://github.com/azerothl/song-maker/releases)
