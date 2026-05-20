# Irish Tennis Data

Open dataset of tennis match results from clubs across Ireland.

**[Browse the data →](https://laceup.club/ireland-tennis/data-explorer)**

## What's included

| Dataset | Records | Source | Coverage |
|---------|---------|--------|----------|
| League fixtures | ~13,000 | [Dublin Lawn Tennis Council](https://www.dltc.net) | 65 clubs, men's/women's/mixed/junior, winter + summer leagues |
| Tournament matches | ~29,000 | [Tennis Ireland](https://www.tennisireland.ie) via [Tournament Software](https://ti.tournamentsoftware.com) | 114 clubs, sanctioned tour events + club championships |

## API

The data is available via a public REST API (no auth required):

```
# League fixtures (most recent, with scores)
GET https://advtdavpyypnxynkbbfm.supabase.co/rest/v1/league_fixtures
  ?select=fixture_date,opponent_name,score_for,score_against,result,club_league_participations(team_name,division,clubs(name,slug),leagues(name))
  &score_for=not.is.null
  &order=fixture_date.desc
  &limit=100
  &apikey=YOUR_ANON_KEY

# Tournament matches (most recent, with winners)
GET https://advtdavpyypnxynkbbfm.supabase.co/rest/v1/tournament_matches
  ?select=match_date,tournament_name,round,player1_name,player2_name,winner,set_scores,clubs(name,slug)
  &winner=not.is.null
  &order=match_date.desc
  &limit=100
  &apikey=YOUR_ANON_KEY
```

The API key is the Supabase anon key (public, read-only, rate-limited). See the [PostgREST docs](https://postgrest.org/en/stable/references/api.html) for filtering, pagination, and embedding syntax.

## Data sources

- **DLTC** — League fixture data scraped from the [Dublin Lawn Tennis Council](https://www.dltc.net) directory API. Covers inter-club league results (men's, women's, mixed, junior, senior, floodlight) for the Dublin/Leinster region.
- **Tennis Ireland** — Tournament match results scraped from [Tournament Software](https://ti.tournamentsoftware.com) (ti.tournamentsoftware.com), the platform Tennis Ireland uses for all sanctioned tournaments. Covers club championships, tour events, and open tournaments nationwide.

Neither DLTC nor Tennis Ireland are affiliated with this project. Data is aggregated from publicly accessible sources.

## Freshness

Data is refreshed automatically every Monday morning via GitHub Actions.

## Contributing

Found an error? Missing a club? Wrong score?

- **Open an issue** — describe what's wrong and we'll fix it
- **Submit a PR** — if you have corrected data, submit it as a CSV or JSON file

## License

- **Database structure**: [Open Database License (ODbL v1.0)](http://opendatacommons.org/licenses/odbl/1.0/)
- **Individual data points**: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

Attribution: "Data from [laceup](https://laceup.club), sourced from DLTC and Tennis Ireland"

## Links

- [Data Explorer](https://laceup.club/ireland-tennis/data-explorer) — browse and filter the data
- [laceup](https://laceup.club) — tennis club management platform
- [DLTC](https://www.dltc.net) — Dublin Lawn Tennis Council
- [Tennis Ireland](https://www.tennisireland.ie) — national governing body
