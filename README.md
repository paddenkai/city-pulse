# City Pulse

A live map and feed of what's happening around Santa Monica, built from public records:

- **Police calls**: Santa Monica PD calls for service, last 72 hours, block-level locations
- **Permits**: building permits filed or issued in the last 45 days (renovations, new construction, demolitions)
- **New businesses**: business licenses that newly appear in the city's list
- **Liquor licenses**: pending CA ABC applications plus recently issued licenses in Santa Monica, which give early warning of new bars and restaurants

## How it works

```
GitHub Action (every ~30 min)
  └─ scripts/update.py
       ├─ Santa Monica Open Data API  → police, permits, business licenses
       ├─ CA ABC daily export (zip)   → liquor licenses
       └─ US Census geocoder          → map pins for addresses without coordinates
       ↓
  data/pulse.json  (committed to the repo)
       ↓
index.html + app.js on GitHub Pages reads it
```

There's no server and nothing to pay for. The script uses only the Python standard library.

## Setup (about 5 minutes)

1. Create a new GitHub repo, e.g. `city-pulse`, and upload everything in this folder, including the hidden `.github` folder.
2. **Settings → Actions → General → Workflow permissions**: choose **Read and write permissions** and save. The Action needs this to commit the data file.
3. **Actions tab → "Update City Pulse data" → Run workflow**. It takes a minute or two.
4. **Settings → Pages**: Source = *Deploy from a branch*, Branch = `main`, folder `/ (root)`.
5. Open `https://<your-username>.github.io/city-pulse/`. On iPhone, use Share → Add to Home Screen.

## Things to know

- **New businesses and new liquor licenses start empty.** The first run records everything that already exists as a baseline. From then on, anything that shows up is flagged as new. Pending liquor applications appear right away.
- **Map pins fill in gradually.** The Census geocoder is capped at 80 lookups per run, and results are cached in `data/state/geocode_cache.json`.
- **Check the first run's log.** It prints the ABC export's column names and how they were mapped. If the liquor step fails, the log shows why, and the other sources still update.
- **Police data lag:** the city says the feed refreshes about every 30 minutes, but some calls show up hours later. If the police list is empty, the log prints the newest record the city returned.
- **Fire calls** aren't included because the city's fire dataset has been frozen since November 2023. It can be added if the city brings it back.
- GitHub can delay scheduled runs or pause them after 60 days of no repo activity. The data commits count as activity, so this shouldn't happen.

## Tuning

At the top of `scripts/update.py`:

| Setting | Default | What it does |
|---|---|---|
| `POLICE_HOURS` | 72 | How far back police calls go |
| `PERMIT_DAYS` | 45 | How far back permits go |
| `NEW_BUSINESS_DAYS` | 60 | How long a new business or license stays "new" |
| `LIQUOR_ISSUED_DAYS` | 120 | Window for recently issued liquor licenses |
| `GEOCODE_PER_RUN` | 80 | Census lookups per run |

## Sources

- City of Santa Monica Open Data: https://data.santamonica.gov (ODC-BY license)
- California ABC licensing reports: https://www.abc.ca.gov/licensing/licensing-reports/
- US Census Geocoder: https://geocoding.geo.census.gov
- Map tiles: © OpenStreetMap contributors, © CARTO
