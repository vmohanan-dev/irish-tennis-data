import { readFile, writeFile, stat } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';
import * as cheerio from 'cheerio';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const DATA_DIR = resolve(__dirname, 'data');
const CACHE_DIR = resolve(DATA_DIR, 'ti-cache');
const SUMMARY_PATH = resolve(DATA_DIR, 'ti-sync-summary.json');
const CLUB_MAPPING_PATH = resolve(DATA_DIR, 'ts-club-mapping.json');

const TS_BASE = 'https://ti.tournamentsoftware.com';

const REQUEST_DELAY_MS = 300;
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const FETCH_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type SetScore = {
  player1: number;
  player2: number;
  player1Won: boolean;
};

type ParsedMatch = {
  tournamentName: string;
  tournamentUuid: string;
  drawName: string | null;
  drawNumber: number;
  round: string;
  player1Name: string;
  player1Seed: string | null;
  player2Name: string;
  player2Seed: string | null;
  winner: 1 | 2 | null;
  setScores: SetScore[];
  matchDate: string | null;
  venue: string | null;
  sourceMatchId: string;
};

type TournamentInfo = {
  name: string;
  uuid: string;
  clubName: string | null;
};

type SyncSummary = {
  timestamp: string;
  clubsSearched: number;
  tournamentsFound: number;
  tournamentsScraped: number;
  matchesExtracted: number;
  matchesUpserted: number;
  unmatchedClubs: string[];
  errors: string[];
};

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const NO_CACHE = args.includes('--no-cache');
const MAX_TOURNAMENTS = (() => {
  const idx = args.indexOf('--max-tournaments');
  return idx >= 0 ? parseInt(args[idx + 1], 10) || 50 : 50;
})();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function cacheKeyForUrl(url: string): string {
  return url
    .replace(/^https?:\/\//, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .slice(0, 200);
}

async function isCacheFresh(path: string): Promise<boolean> {
  if (NO_CACHE) return false;
  try {
    const s = await stat(path);
    return Date.now() - s.mtimeMs < CACHE_MAX_AGE_MS;
  } catch {
    return false;
  }
}

function parseDate(dateStr: string): string | null {
  // Formats: "Sat 22/06/2024 13:00", "22/06/2024", "2024-06-22"
  const ddmmyyyy = dateStr.match(/(\d{2})\/(\d{2})\/(\d{4})/);
  if (ddmmyyyy) return `${ddmmyyyy[3]}-${ddmmyyyy[2]}-${ddmmyyyy[1]}`;
  const iso = dateStr.match(/(\d{4}-\d{2}-\d{2})/);
  if (iso) return iso[1];
  return null;
}

// ---------------------------------------------------------------------------
// Cookie handling for Tournament Software
// ---------------------------------------------------------------------------

let tsCookies: string[] = [];

async function acceptTsCookies(): Promise<void> {
  await sleep(REQUEST_DELAY_MS);
  const resp = await fetch(`${TS_BASE}/cookiewall/Save`, {
    method: 'POST',
    headers: {
      ...FETCH_HEADERS,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: 'ReturnUrl=/&SettingsOpen=false',
    redirect: 'manual',
  });

  const setCookies = resp.headers.getSetCookie?.() ?? [];
  tsCookies = setCookies.map((c) => c.split(';')[0]);
  console.log(`[ti-scraper] Cookie wall accepted (${tsCookies.length} cookies)`);
}

async function fetchTs(url: string, ext: string): Promise<string> {
  const cacheFile = resolve(CACHE_DIR, cacheKeyForUrl(url) + ext);

  if (await isCacheFresh(cacheFile)) {
    return readFile(cacheFile, 'utf8');
  }

  await sleep(REQUEST_DELAY_MS);
  const resp = await fetch(url, {
    headers: {
      ...FETCH_HEADERS,
      Cookie: tsCookies.join('; '),
      'X-Requested-With': 'XMLHttpRequest',
    },
    redirect: 'follow',
  });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  const body = await resp.text();
  await writeFile(cacheFile, body, 'utf8');
  return body;
}

// ---------------------------------------------------------------------------
// Step 1: Discover club → tournament mappings via TS club pages
// ---------------------------------------------------------------------------

async function getClubTournaments(
  tsClubId: string,
): Promise<TournamentInfo[]> {
  const url = `${TS_BASE}/association/group/${tsClubId}`;

  try {
    const html = await fetchTs(url, '.html');
    const $ = cheerio.load(html);
    const tournaments: TournamentInfo[] = [];
    const seen = new Set<string>();

    $('a[href*=tournament]').each((_, el) => {
      const text = $(el).text().trim();
      const href = $(el).attr('href') || '';
      const match = href.match(
        /(?:id=|tournament\/)([A-F0-9-]{36})/i,
      );
      if (match && text.length > 5 && !seen.has(match[1])) {
        seen.add(match[1]);
        tournaments.push({
          name: text,
          uuid: match[1],
          clubName: null,
        });
      }
    });

    return tournaments;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Step 2: Scrape match results from a tournament
// ---------------------------------------------------------------------------

function parseMatchesFromHtml(
  html: string,
  tournamentName: string,
  tournamentUuid: string,
  drawNumber: number,
  drawName: string | null,
): ParsedMatch[] {
  const $ = cheerio.load(html);
  const matches: ParsedMatch[] = [];

  $('.match').each((i, el) => {
    const match = $(el);
    const fullText = match.text().replace(/\s+/g, ' ');
    if (/Bye/i.test(fullText)) return;

    const round =
      match.find('.tag--round .nav-link__value').text().trim() ||
      match
        .find('.match__header-title-item .nav-link__value')
        .first()
        .text()
        .trim();

    if (!round) return;

    // Parse players from match__row
    const players: Array<{
      name: string;
      seed: string | null;
      won: boolean;
    }> = [];
    match.find('.match__row').each((_, row) => {
      const name = $(row)
        .find('.match__row-title-value-content')
        .text()
        .replace(/\s+/g, ' ')
        .trim();
      const seedText = $(row)
        .find('.match__row-title-prefix')
        .text()
        .replace(/[\[\]]/g, '')
        .trim();
      const won = $(row).hasClass('has-won');
      if (name) players.push({ name, seed: seedText || null, won });
    });

    if (players.length < 2) return;
    if (!players.some((p) => p.won)) return;

    // Parse set scores from points lists in match__body
    // Each ul.points represents one set, containing 2 li.points__cell (one per player)
    const setScores: SetScore[] = [];
    match.find('ul.points, .points').each((_, pointsList) => {
      const cells: Array<{ score: number; won: boolean }> = [];
      $(pointsList)
        .find('.points__cell')
        .each((_, cell) => {
          const val = $(cell).text().trim();
          if (/^\d+$/.test(val)) {
            cells.push({
              score: parseInt(val, 10),
              won: $(cell).hasClass('points__cell--won'),
            });
          }
        });
      if (cells.length === 2) {
        setScores.push({
          player1: cells[0].score,
          player2: cells[1].score,
          player1Won: cells[0].won,
        });
      }
    });

    // Parse date/venue from footer
    const footerText = match
      .find('.match__footer-list-item')
      .first()
      .text()
      .replace(/\s+/g, ' ')
      .trim();
    const matchDate = parseDate(footerText);
    const venue = match
      .find('.match__footer-list-item')
      .eq(1)
      .text()
      .replace(/\s+/g, ' ')
      .trim() || null;

    const winner: 1 | 2 | null = players[0].won
      ? 1
      : players[1].won
        ? 2
        : null;

    const sourceMatchId = `ts:${tournamentUuid}:d${drawNumber}:m${i}:${players[0].name.slice(0, 10)}v${players[1].name.slice(0, 10)}`.replace(
      /[^a-zA-Z0-9:_-]/g,
      '',
    );

    matches.push({
      tournamentName,
      tournamentUuid,
      drawName,
      drawNumber,
      round,
      player1Name: players[0].name,
      player1Seed: players[0].seed,
      player2Name: players[1].name,
      player2Seed: players[1].seed,
      winner,
      setScores,
      matchDate,
      venue,
      sourceMatchId,
    });
  });

  return matches;
}

async function scrapeTournamentMatches(
  tournament: TournamentInfo,
): Promise<ParsedMatch[]> {
  const allMatches: ParsedMatch[] = [];

  // Get the draw page to find available draw numbers and names
  const drawPageUrl = `${TS_BASE}/tournament/${tournament.uuid}/draw/1`;
  let drawNames: Map<number, string> = new Map();

  try {
    const drawHtml = await fetchTs(drawPageUrl, '.html');
    const $ = cheerio.load(drawHtml);
    $('select option, a[href*="draw="], a[href*="/draw/"]').each((_, el) => {
      const href = $(el).attr('href') || $(el).attr('value') || '';
      const drawMatch = href.match(/[?&]draw=(\d+)|\/draw\/(\d+)/);
      if (drawMatch) {
        const num = parseInt(drawMatch[1] || drawMatch[2], 10);
        const name = $(el).text().trim();
        if (name && name.length > 2) drawNames.set(num, name);
      }
    });
  } catch {
    // Fall through — try draws 1-6 without names
  }

  const maxDraw = drawNames.size > 0 ? Math.max(...drawNames.keys()) : 6;

  for (let draw = 1; draw <= Math.min(maxDraw, 12); draw++) {
    const matchesUrl = `${TS_BASE}/tournament/${tournament.uuid}/Draw/${draw}/GetMatchesContent?tabindex=1`;

    try {
      const html = await fetchTs(matchesUrl, '.html');
      if (html.length < 200) continue;

      const drawName = drawNames.get(draw) || null;
      const matches = parseMatchesFromHtml(
        html,
        tournament.name,
        tournament.uuid,
        draw,
        drawName,
      );
      allMatches.push(...matches);
    } catch {
      // Draw doesn't exist, move on
    }
  }

  return allMatches;
}

// ---------------------------------------------------------------------------
// Step 3: DB upsert
// ---------------------------------------------------------------------------

async function upsertMatch(
  supabase: SupabaseClient,
  clubId: string,
  match: ParsedMatch,
): Promise<boolean> {
  const row = {
    club_id: clubId,
    tournament_name: match.tournamentName,
    tournament_uuid: match.tournamentUuid,
    draw_name: match.drawName,
    draw_number: match.drawNumber,
    round: match.round,
    player1_name: match.player1Name,
    player1_seed: match.player1Seed,
    player2_name: match.player2Name,
    player2_seed: match.player2Seed,
    winner: match.winner,
    set_scores: match.setScores,
    match_date: match.matchDate,
    venue: match.venue,
    source_match_id: match.sourceMatchId,
    raw_data: {
      round: match.round,
      setScores: match.setScores,
      matchDate: match.matchDate,
      venue: match.venue,
    },
  };

  const { error } = await supabase
    .from('tournament_matches')
    .upsert(row, { onConflict: 'source_match_id' });

  if (error) {
    console.warn(
      `[ti-scraper] Warning: upsert failed for ${match.sourceMatchId}: ${error.message}`,
    );
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Step 4: Main orchestration
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('[ti-scraper] Tennis Ireland Tournament Scraper');
  console.log(`[ti-scraper] Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);
  console.log(`[ti-scraper] Max tournaments per club: ${MAX_TOURNAMENTS}`);
  console.log(
    `[ti-scraper] Cache: ${NO_CACHE ? 'disabled' : 'enabled (24h TTL)'}`,
  );
  console.log('');

  // Ensure cache directory exists
  if (!existsSync(CACHE_DIR)) {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(CACHE_DIR, { recursive: true });
  }

  const summary: SyncSummary = {
    timestamp: new Date().toISOString(),
    clubsSearched: 0,
    tournamentsFound: 0,
    tournamentsScraped: 0,
    matchesExtracted: 0,
    matchesUpserted: 0,
    unmatchedClubs: [],
    errors: [],
  };

  // Load laceup clubs from DB
  const supabaseUrl =
    process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const supabaseKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.VITE_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error(
      '[ti-scraper] ERROR: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY required',
    );
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, supabaseKey);

  const { data: clubs, error: clubsError } = await supabase
    .from('clubs')
    .select('id, name, slug')
    .is('archived_at', null)
    .is('deleted_at', null)
    .order('name');

  if (clubsError || !clubs) {
    console.error('[ti-scraper] Failed to load clubs:', clubsError?.message);
    process.exit(1);
  }

  console.log(`[ti-scraper] Loaded ${clubs.length} clubs from DB`);

  // Load static club → TS UUID mapping (pre-built, avoids per-club search)
  type ClubMappingEntry = { tsClubId: string; name: string };
  let clubMapping: Record<string, ClubMappingEntry> = {};
  if (existsSync(CLUB_MAPPING_PATH)) {
    clubMapping = JSON.parse(await readFile(CLUB_MAPPING_PATH, 'utf8'));
    console.log(
      `[ti-scraper] Loaded ${Object.keys(clubMapping).length} club→TS mappings from ts-club-mapping.json`,
    );
  } else {
    console.error(
      '[ti-scraper] ERROR: ts-club-mapping.json not found. Run the mapping generator first.',
    );
    process.exit(1);
  }

  // Accept TS cookies
  await acceptTsCookies();

  // For each mapped club, get tournaments, scrape matches
  const allMatches: Array<{ clubId: string; match: ParsedMatch }> = [];

  for (const club of clubs) {
    summary.clubsSearched++;

    const mapping = clubMapping[club.slug];
    if (!mapping) continue;

    const tsClubId = mapping.tsClubId;

    // Get tournaments from the club's TS page
    const tournaments = await getClubTournaments(tsClubId);
    if (tournaments.length === 0) continue;

    summary.tournamentsFound += tournaments.length;
    console.log(
      `[ti-scraper] ${club.name}: ${tournaments.length} tournaments on TS`,
    );

    // Only scrape recent tournaments (limit to MAX_TOURNAMENTS most recent)
    const recentTournaments = tournaments.slice(0, MAX_TOURNAMENTS);

    for (const tournament of recentTournaments) {
      try {
        const matches = await scrapeTournamentMatches(tournament);
        summary.tournamentsScraped++;

        for (const m of matches) {
          allMatches.push({ clubId: club.id, match: m });
        }

        if (matches.length > 0) {
          console.log(
            `  ${tournament.name.slice(0, 50)}: ${matches.length} matches`,
          );
        }
      } catch (err) {
        summary.errors.push(
          `Failed to scrape ${tournament.name}: ${err}`,
        );
      }
    }
  }

  summary.matchesExtracted = allMatches.length;
  console.log(
    `\n[ti-scraper] Extracted ${allMatches.length} matches from ${summary.tournamentsScraped} tournaments`,
  );

  if (DRY_RUN) {
    console.log('\n[ti-scraper] DRY RUN — skipping DB upserts');

    for (const { match } of allMatches.slice(0, 10)) {
      const scoreStr = match.setScores
        .map((s) => `${s.player1}-${s.player2}`)
        .join(' ');
      const winner = match.winner === 1 ? match.player1Name : match.player2Name;
      console.log(
        `  ${match.round}: ${match.player1Name} vs ${match.player2Name} → ${winner || '?'} (${scoreStr || 'no scores'})`,
      );
    }

    await writeFile(
      SUMMARY_PATH,
      JSON.stringify(summary, null, 2) + '\n',
      'utf8',
    );
    console.log(`\n[ti-scraper] Summary written to ${SUMMARY_PATH}`);
    return;
  }

  // Upsert matches
  for (const { clubId, match } of allMatches) {
    const ok = await upsertMatch(supabase, clubId, match);
    if (ok) summary.matchesUpserted++;
  }

  console.log('\n=== TI Tournament Sync Summary ===');
  console.log(`Clubs searched:        ${summary.clubsSearched}`);
  console.log(`Tournaments found:     ${summary.tournamentsFound}`);
  console.log(`Tournaments scraped:   ${summary.tournamentsScraped}`);
  console.log(`Matches extracted:     ${summary.matchesExtracted}`);
  console.log(`Matches upserted:      ${summary.matchesUpserted}`);
  console.log(`Errors:                ${summary.errors.length}`);

  await writeFile(
    SUMMARY_PATH,
    JSON.stringify(summary, null, 2) + '\n',
    'utf8',
  );
  console.log(`\n[ti-scraper] Summary written to ${SUMMARY_PATH}`);
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

if (existsSync(resolve(__dirname, '../.env.local'))) {
  const { config } = await import('dotenv');
  config({ path: resolve(__dirname, '../.env.local') });
}

main().catch((err) => {
  console.error('[ti-scraper] FATAL:', err);
  process.exit(1);
});
