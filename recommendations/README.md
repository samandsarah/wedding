# Explore the neighborhood (/recommendations)

A map with category pins and the matching list, in two tabs (Ocean Park, Old San Juan).
Everything shown comes from **`recommendations/places.json`**. Adding a place is a data-only
change: no code, no backend.

## Add a place

1. Copy an existing entry in `places.json` and change it:

   ```json
   {
     "id": "la-placita",
     "name": "La Placita de Santurce",
     "region": "ocean-park",
     "category": "food",
     "favorite": false,
     "description": "Market square by day, outdoor party by night, especially Thursday to Saturday.",
     "address": "Calle Dos Hermanos, San Juan, PR 00909",
     "website": "https://example.com",
     "lat": 18.44912,
     "lng": -66.06540,
     "enabled": true,
     "sortOrder": 50
   }
   ```

   - `id`: lowercase letters, digits and dashes, unique.
   - `region`: `ocean-park` or `old-san-juan`. The region and category lists are at the top of
     the file; a new region or category can be added there too.
   - `category`: `food`, `coffee`, `shopping`, `essentials`, `activities`, or `landmark` (a
     wedding venue: it gets the gold-ringed heart pin and stays on the map whatever filter is
     chosen).
   - `favorite: true` adds the ★ Our favorite tag.
   - `address` is shown in the list and used for the Google Maps link (name + address search).
     If Google picks the wrong place, add `"mapsQuery": "exact text to search"`. Apple Maps always
     drops its pin on `lat`/`lng`.
   - `website` is optional and must start with `https://`.
   - `sortOrder`: smaller numbers come first within the list (venues always lead).
   - `enabled: false` keeps a draft in the file without showing it.

2. **Coordinates.** On a phone, open Google Maps, long-press the exact entrance, and copy the
   numbers it shows (latitude first, e.g. `18.45185, -66.05774`). On a computer, right-click the
   spot in Google Maps and click the numbers at the top of the menu to copy them. Check the pin on
   the street view or satellite view: the right building and the right side of the street.
   Never guess a "nearby" point; leave the entry `enabled: false` until you have the real one.

3. Check, preview, publish:

   ```bash
   python3 recommendations/check.py          # lists any entry the page would skip, and why
   python3 -m http.server 8000               # then open http://localhost:8000/recommendations/
   git commit -am "Recommendations: add La Placita" && git push origin cats:main
   ```

   The page skips any entry that fails the same checks (and says why in the browser console), so a
   typo hides one place, never the page.

## How the page behaves

- Ocean Park is the default tab; `#old-san-juan` in the link opens the other one. Switching tab
  resets the filter to All and fits the map to that area only.
- Category chips show only categories present in the current area.
- Tapping a pin opens a small card (name, category, note, map links) and highlights the row in the
  list; "Show on map" in the list does the reverse.
- On phones one finger scrolls the page and two fingers move or zoom the map, so the map never
  traps scrolling. There are zoom buttons and a ⤢ "show all pins" button.
- Map tiles come from OpenStreetMap (attribution shown, no key, normal browser requests only). If
  the map library or tiles fail, the list still has everything, with directions links.
- No ratings, opening hours or walking times: guests follow the map links for those.
