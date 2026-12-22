# Titre H1
## Titre H2
### Titre H3
#### Titre H4
##### Titre H5
###### Titre H6

Titre alternatif H1
===

Titre alternatif H2
---

## Texte

**Gras**, *italique*, ***gras italique***, ~~barré~~, `code inline`, <ins>souligné</ins>, H<sub>2</sub>O, x<sup>2</sup>, <kbd>Ctrl</kbd> + <kbd>C</kbd>, <mark>surligné</mark>

Caractères échappés : \*pas en italique\*, \# pas un titre

Première ligne avec un retour forcé\
Deuxième ligne

Accents et unicode : é è ç œ ß 日本語 العربية

Emojis : :rocket: :tada: :bug: 🔥

Couleurs : `#0969DA` `rgb(9, 105, 218)` `hsl(212, 92%, 45%)`

<!-- Ce commentaire ne doit pas s'afficher -->

## Liens et références

- [Lien simple](https://github.com)
- [Lien avec titre](https://github.com "Titre au survol")
- [Lien par référence][ref]
- [Lien vers une section](#tableaux)
- Autolien : https://github.com
- Issue : #1
- Issue d'un autre repo : octocat/Hello-World#1
- Mention neutralisée : `@username`

[ref]: https://docs.github.com

## Listes

- Niveau 1
  - Niveau 2
    - Niveau 3

1. Premier
2. Deuxième
   1. Sous-élément
   2. Sous-élément
3. Troisième

- [x] Tâche terminée
- [ ] Tâche à faire
  - [x] Sous-tâche terminée
  - [ ] Sous-tâche à faire

## Citations

> Citation simple
>
> > Citation imbriquée
>
> - Liste dans une citation
> - Avec du **gras** et du `code`

## Alertes

> [!NOTE]
> Information utile.

> [!TIP]
> Petit conseil.

> [!IMPORTANT]
> Information importante.

> [!WARNING]
> Attention à ça.

> [!CAUTION]
> Action risquée.

## Code

```js
const greet = (name) => {
  console.log(`Hello ${name} !`);
  return { ok: true, count: 42 };
};
```

```python
def fibo(n: int) -> int:
    return n if n < 2 else fibo(n - 1) + fibo(n - 2)
```

```diff
- ancienne ligne
+ nouvelle ligne
  ligne inchangée
```

```json
{ "name": "test", "version": "1.0.0", "private": true }
```

```
Bloc sans langage, avec une ligne très longue pour tester le scroll horizontal : lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor
```

    Bloc de code par indentation

````md
```js
// Bloc de code dans un bloc de code
```
````

## Tableaux

| Gauche | Centre | Droite |
| :--- | :---: | ---: |
| Texte | **Gras** | 10 € |
| `code` | [Lien](https://github.com) | 1 000 € |
| Pipe \| échappé | :white_check_mark: | ~~50 €~~ |

<table>
  <tr>
    <th colspan="2">Tableau HTML fusionné</th>
  </tr>
  <tr>
    <td rowspan="2">Deux lignes</td>
    <td>A</td>
  </tr>
  <tr>
    <td>B</td>
  </tr>
</table>

## Images

![Image simple](https://placehold.co/600x200/png)

[![Image cliquable](https://img.shields.io/badge/status-test-brightgreen)](https://github.com)

<p align="center">
  <img src="https://placehold.co/200x100/png" width="200" alt="Image centrée">
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://placehold.co/400x100/222/fff/png?text=Dark">
  <img src="https://placehold.co/400x100/eee/000/png?text=Light" alt="Image selon le thème">
</picture>

![Image cassée](https://example.com/introuvable.png)

## Sections repliables

<details>
<summary>Clique pour ouvrir</summary>

Contenu avec du **markdown** :

```bash
echo "caché"
```

<details>
<summary>Section imbriquée</summary>

Encore plus caché.

</details>

</details>

<details open>
<summary>Ouverte par défaut</summary>

Déjà visible.

</details>

## Maths

Inline : $E = mc^2$

$$
\int_{-\infty}^{\infty} e^{-x^2} dx = \sqrt{\pi}
$$

```math
\begin{pmatrix} a & b \\ c & d \end{pmatrix}
```

## Mermaid

```mermaid
flowchart LR
    A[Début] --> B{Ça marche ?}
    B -->|Oui| C[Super]
    B -->|Non| D[Debug]
    D --> B
```

```mermaid
sequenceDiagram
    Client->>Serveur: Requête
    Serveur-->>Client: Réponse
```

```mermaid
pie title Répartition
    "Code" : 60
    "Debug" : 30
    "Café" : 10
```

## Carte GeoJSON

```geojson
{
  "type": "FeatureCollection",
  "features": [
    {
      "type": "Feature",
      "properties": { "name": "Paris" },
      "geometry": { "type": "Point", "coordinates": [2.3522, 48.8566] }
    }
  ]
}
```

## Modèle 3D STL

```stl
solid pyramide
  facet normal 0 0 -1
    outer loop
      vertex 0 0 0
      vertex 0 1 0
      vertex 1 0 0
    endloop
  endfacet
  facet normal 0 -1 0
    outer loop
      vertex 0 0 0
      vertex 1 0 0
      vertex 0 0 1
    endloop
  endfacet
  facet normal -1 0 0
    outer loop
      vertex 0 0 0
      vertex 0 0 1
      vertex 0 1 0
    endloop
  endfacet
  facet normal 0.577 0.577 0.577
    outer loop
      vertex 1 0 0
      vertex 0 1 0
      vertex 0 0 1
    endloop
  endfacet
endsolid pyramide
```

## Notes de bas de page

Une phrase avec une note[^1] et une autre[^note].

[^1]: Première note.
[^note]: Note nommée, avec du **gras**.

## Séparateurs

---

***

Fin du test :checkered_flag:
