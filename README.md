# City Pulse

A live command center for the Santa Monica and Malibu coast: https://paddenkai.github.io/city-pulse/

| Layer | Source | How fresh |
|---|---|---|
| Cameras (PCH, I-10) | Caltrans | Live video when a camera is up; status rechecked every 2 to 3 minutes |
| Aircraft | adsb.fi | Every 15 seconds, moved along their heading in between |
| CHP incidents | CHP | Every couple of minutes |
| Weather, waves, tide, quakes | NWS, Open-Meteo, NOAA, USGS | Every 2 minutes |
| Police calls (Santa Monica only) | City open data | About a day behind, because the city posts late |

## How it works

- `index.html` is the whole page. It draws its own map from `data/geo.json` (coast and roads from the US Census, terrain from AWS terrain tiles).
- `supabase/functions/city-pulse-relay` is a small read-only Supabase function for the feeds a browser can't read directly: aircraft, CHP and camera status. It uses no database tables.
- `.github/workflows/update.yml` runs `scripts/update.py`, which writes `data/calls.json` and `data/cams.json`. GitHub often delays scheduled runs by hours.

## Notes

- adsb.fi and Open-Meteo are free for non-commercial use only.
- If a camera ID is added by Caltrans, add it to `CAMS` in the relay so its status gets checked.
- `data/debug.json` shows how the last update went.
- Permits, business licenses and liquor licenses were removed in December 2026. The old version is in the git history.
