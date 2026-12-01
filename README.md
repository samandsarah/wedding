# Sarah & Sam - Puerto Rico celebration

Static guest site for December 4-6, 2026 in Ocean Park, San Juan.

## Local preview

From this repository:

    python3 -m http.server 8000

Then open http://localhost:8000/.

## Deployment

The site is published from the `main` branch as the GitHub Pages project site:

https://samandsarah.github.io/wedding/

It is dependency-free HTML, CSS, and JavaScript. The design combines the
wayfinding structure of the Cambridge wedding microsite with Número Uno's
pink-and-emerald botanical wallpaper, beach-house iconography, and a secondary
coquí mark.

## Homepage menu and launch-only links

The homepage header carries a **Menu** (`<details id="site-menu">` in `index.html`; styles under
"Menu" in `styles.css`). It works without script; `app.js` adds closing on a tap outside, Escape
and link taps, and turns the header into a slim bar once the page is scrolled. A new guest page
gets one `<li>` in the menu's "More for guests" list and one `guide-card` in the "More for the
weekend" section.

Links that should not show before launch (Cat Bingo, the playlist, song requests) are already in
`index.html`, marked `hidden data-launch`; the two texts they replace are marked `data-prelaunch`.
At launch, remove the `data-prelaunch` elements and delete ` hidden data-launch` everywhere. Do
not un-hide them one by one before that.
