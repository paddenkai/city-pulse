# City Pulse

A live command center for the Santa Monica and Malibu coast: https://paddenkai.github.io/city-pulse/

| Layer | Source | How fresh |
|---|---|---|
| Live video streams | YouTube, by each stream's owner | Live |
| Heat spots | NASA FIRMS, NOAA-20 and NOAA-21 | A few satellite passes a day |
| Traffic reports, weather maps | Waze and Windy embeds | Live, loaded when tapped |
| Extra webcams | Windy (needs a free key) | Every few minutes |
| Satellite | NOAA GOES-18 | Every 5 to 10 minutes |
| Highway cameras (PCH, 10, 101, 405, 105, 23) | Caltrans | Live video when a camera is up; status rechecked every 2 to 3 minutes |
| Wildfire cams | ALERTCalifornia, UC San Diego | Newest photo when you tap a lookout |
| Malibu crime reports | LA County Sheriff | Last 60 days, posted weekly, 1 to 2 weeks behind |
| Aircraft | adsb.fi | Every 15 seconds, moved along their heading in between |
| CHP incidents | CHP | Every couple of minutes |
| Road closures and signs | Caltrans | Every 5 minutes |
| Power outages | Utilities via Cal OES | Every 2 minutes |
| Wildfires, air quality | National interagency feed, Open-Meteo | Every 2 minutes |
| Weather, waves, tide, quakes | NWS, Open-Meteo, NOAA, USGS | Every 2 minutes |
| Police calls (Santa Monica only) | City open data | About a day behind, because the city posts late |

## How it works

- `index.html` is the whole page. It draws its own map from `data/geo.json` (coast and roads from the US Census, terrain from AWS terrain tiles).
- `supabase/functions/city-pulse-relay` is a small read-only Supabase function for the feeds a browser can't read directly: aircraft, CHP, wildfire cam list and camera status. Its only table is `city_pulse_frames`.
- `.github/workflows/update.yml` runs `scripts/update.py`, which writes `data/calls.json` and `data/cams.json`. GitHub often delays scheduled runs by hours.

## Modes

- **Wall:** the Wall button cycles through every working camera, full screen.
- **Fire mode:** turns on by itself when a new or growing wildfire is within 8 miles of the coast road. Small unsized reports inland in the city are ignored. Add `#drill` to the address to preview it.
- **Time-lapse:** the database timer `city-pulse-timelapse` calls the relay every 10 minutes. It saves links to lookout pictures, not the pictures, and deletes them after 26 hours. To stop it: `select cron.unschedule('city-pulse-timelapse');`

## Turning on the Windy webcams

1. Sign in at https://api.windy.com/keys and create a free Webcams key.
2. In Supabase, open the project, then Edge Functions, then Secrets.
3. Add a secret named `WINDY_KEY` with the key as its value. The webcams appear on the site within a few minutes. Never put the key in this repo.

## Notes

- adsb.fi, Open-Meteo and ALERTCalifornia are free for non-commercial use only. ALERTCalifornia must be credited, and its pictures shown uncropped.
- Sheriff's reports use an allow-list of types. Domestic, child, sex and family cases are never requested, because a pin could identify a victim.
- New Caltrans cameras in the area are picked up automatically.
- The YouTube streams are listed in `TUBE` in `index.html`. If an owner restarts a stream, its ID changes and needs updating there.
- Only cameras their owners publish for the public belong here. Never add someone's unsecured private camera.
- `data/debug.json` shows how the last update went.
- Permits, business licenses and liquor licenses were removed in December 2026. The old version is in the git history.
