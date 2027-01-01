# Universal Circles — Design

Universal groups are open commons circles that **any signed-in user can browse,
list into, and transact in without joining**. The two launch instances are:

| Circle | Purpose | `preferred_listing_type` |
| --- | --- | --- |
| **Book Shelf** (`circle_type: library`) | Borrow (and give) books with anyone in reach | `borrow` |
| **The Gift of Giving** | Give away any product people no longer need | `giveaway` |

A neighbourhood circle is a membership community. A universal circle is a
public shelf: membership, if it exists at all, is only for its curators
(creator + admins). Nobody ever has to join one to use it.

## Data model

Two new properties on the `circles/{circleId}` document:

```js
{
  is_universal: boolean,              // default false
  preferred_listing_type: 'borrow'    // 'borrow' | 'giveaway' | 'swap' | null
                                      // LOCKED listing type for this circle: Add Item
                                      // forces it (other types disabled) and rules
                                      // reject other types on the primary circle_id
}
```

Rules (`firestore.rules`):

- Only a **superadmin** may create a circle with `is_universal: true`, or change
  `is_universal` / `preferred_listing_type` afterwards. Circle creators and
  admins can edit everything else about their circle. This makes "universal"
  a platform designation, not a vanity flag anyone can claim.
- Creating a listing into a universal circle **requires a category**:
  `categories` must be a non-empty list and `category` a non-empty string
  (enforced in `addItem` client-side and in rules for `circle_id` listings;
  `add-item.html` already requires ≥1 category for every listing).

Well-known launch instances are marked by a superadmin using
`scripts/mark-universal-circles.js` (dry-run by default), which finds circles
by slug/name and stamps `is_universal` + `preferred_listing_type`:

```bash
node scripts/mark-universal-circles.js                 # preview (dry run)
node scripts/mark-universal-circles.js --apply         # write
node scripts/mark-universal-circles.js --slug the-gift-of-giving --type giveaway --apply
```

## Access model

| Action | Anonymous | Signed-in non-member | Member/curator |
| --- | --- | --- | --- |
| View circle landing, inventory, categories | ✅ | ✅ | ✅ |
| Request / claim a listing (transact) | ❌ (sign-in prompt) | ✅ | ✅ |
| List into the circle | ❌ | ✅ | ✅ |
| Read bulletin/feed | landing placeholder | ✅ read-only | ✅ |
| Post to bulletin, join/leave UI | ❌ | hidden (no join needed) | ✅ |

No Join / Request-to-Join / Leave affordances are shown for universal
circles to non-members (`circles.html` cards show “Open to everyone” +
View; `circle-detail.html` shows the give/claim CTAs instead).

## Seeker experience (find something usable)

Landing on a universal circle (`circle-detail.html`):

1. **Category carousel first.** A horizontally scrolling, snap-scrolling row
   of category cards — *All* plus real categories present in the inventory,
   each with an icon, label and “n available”. Ordering is contextual:
   **available listings desc, then total listings desc**, grouped to root
   categories (subcategories roll up). Tapping a card filters the grid.
   This answers “what’s around here worth browsing?” before a seeker knows
   what they want.
2. **Distance-ranked listings.** With location permission, listings sort
   nearest-first by haversine distance; listings without coordinates sort
   last (never a fabricated distance — `explore.html`/`index.html` still
   contain legacy random-distance placeholders that universal circles must
   not copy). Each card shows a rounded distance (“0.4 mi”, “2 mi”) — the
   exact address stays in `items/{id}/private/location`, revealed only
   after a request is approved.
3. Search (existing Fuse fuzzy search over name/description/semantic tags),
   availability badges, and ratings work as in neighbourhood circles.
   “Available only” is the sensible default filter for a giveaway commons.

If location is denied/unavailable, ranking falls back to newest-first and
the UI says so — distance is an enhancement, never a gate.

## Giver experience (list something in under a minute)

- One prominent **“Give something away”** CTA on the Gift of Giving landing
  (label follows `preferred_listing_type`).
- Goes to `add-item.html?circleId=<id>` with that universal circle
  preselected — no membership check — and the listing type **locked** to
  the circle’s `preferred_listing_type` (other types disabled, with an
  explanatory note; submit and rules enforce the same lock).
- Category is mandatory: seekers discover giveaways through the carousel,
  so an uncategorized listing is undiscoverable by design. The picker is
  the existing search-and-select taxonomy (17 root categories + synonyms),
  parent categories are auto-included.
- Listings default to public visibility / anyone-can-request in universal
  circles; a “circles-only” visibility listing in a universal circle is a
  contradiction and is steered away from in the picker copy.

## Ranking summary

- **Listings:** distance asc (with coords) → no-coords last → newest.
  Search relevance, when a query is typed, still wins over distance
  (Fuse score + distance penalty, as before).
- **Categories (carousel):** available count desc → total count desc →
  label asc. Recomputed from the live inventory on every load; no stored
  counters to drift.
- **Circles list:** universal circles carry an “Universal — open to
  everyone” badge and a View action instead of Join.

## Safety & moderation

- Universal listings are public-inventory items: existing report flow,
  ratings, two-sided confirmation and exact-address-after-approval rules
  all apply unchanged.
- Superadmins can un-mark a circle (`is_universal: false`) instantly if a
  commons is abused; curators keep normal circle-manager powers inside it.
- Distance is displayed rounded; exact pickup location never leaves the
  private subcollection. (Future hardening: store a geohash cell instead
  of raw lat/lng on the public item doc and rank server-side.)

## Rollout

1. Deploy rules + client (this change).
2. Superadmin runs `scripts/mark-universal-circles.js` (dry-run, then
   `--apply`) for Book Shelf (`borrow`) and The Gift of Giving (`giveaway`),
   creating The Gift of Giving first if it doesn’t exist yet
   (`circle_type: specialized`, public).
3. Seed The Gift of Giving with a handful of real giveaways across ≥4
   categories near the launch neighbourhood — an empty commons teaches
   visitors to leave.
4. Watch: listings/week into universal circles, claim rate (completed
   requests ÷ available listings), % listings with coordinates, top
   categories in the carousel vs. real demand (requests by category).

## Explicitly out of scope (v2 candidates)

- Server-side geo ranking / GeoFire-style cells, saved-search alerts and
  “notify me when a bike appears within 3 mi”, want-list matching into
  universal circles, scheduled pickup slots, and per-neighbourhood fronts
  for the same universal circle. The client-side ranking here is correct
  at commons scale (hundreds of listings); revisit when inventory grows
  past ~1–2k concurrent listings.
