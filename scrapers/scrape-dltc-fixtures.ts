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
const CACHE_DIR = resolve(DATA_DIR, 'dltc-cache');
const ENRICHMENT_PATH = resolve(DATA_DIR, 'dltc-club-enrichment.json');
const SUMMARY_PATH = resolve(DATA_DIR, 'dltc-sync-summary.json');

const DLTC_ARCHIVE_URL =
  'https://www.dltc.net/archive/2014-2013-league-results/';
const DLTC_CURRENT_SEASON_URL =
  'https://www.dltc.net/fixtures-results-tables/winter-league-2023/';
const DLTC_API_BASE = 'https://www.dltcdirectory.net/api';

const REQUEST_DELAY_MS = 500;
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

const DLTC_LEAGUE_IDS: Record<string, string> = {
  'Mens Winter League': 'a0d4db17-fbd8-4ad6-995f-93f6dbd90743',
  "Women's Winter League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd90744',
  'Mens Summer League': 'a0d4db17-fbd8-4ad6-995f-93f6dbd90745',
  "Women's Summer League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd90746',
  'Mixed League': 'a0d4db17-fbd8-4ad6-995f-93f6dbd90747',
  "Men's Floodlight League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd90748',
  "Women's Floodlight League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd90749',
  'Ladies Floodlight League': 'a0d4db17-fbd8-4ad6-995f-93f6dbd90749',
  "Men's O/35 Senior League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd9074a',
  "Ladies O/35 Senior League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd9074e',
  "Men's O/45 Senior League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd9074b',
  "Men's O/55 Senior League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd9074c',
  "Men's O/65 League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd9074d',
  "Women's O35 Senior League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd9074e',
  "Women's Over 60 League": 'a0d4db17-fbd8-4ad6-995f-93f6dbd9074f',
  'Junior Boys U14 League': 'a0d4db17-fbd8-4ad6-995f-93f6dbd90750',
  'Junior Boys U18 League': 'a0d4db17-fbd8-4ad6-995f-93f6dbd90751',
  'Junior Girls U14 League': 'a0d4db17-fbd8-4ad6-995f-93f6dbd90752',
  'Junior Girls U18 League': 'a0d4db17-fbd8-4ad6-995f-93f6dbd90753',
};

const FETCH_HEADERS = {
  Accept: 'application/json, text/plain, */*',
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
};

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type DltcDisplayScore = {
  scoreType: number;
  value: string;
};

type DltcFixture = {
  id: string;
  fixtureNumber: number;
  side1Name: string;
  side2Name: string;
  side1Bye: boolean;
  side2Bye: boolean;
  club1Id: string;
  club2Id: string;
  locationClubId: string;
  location: string;
  fixtureDateTime: string;
  isSubmitted: boolean;
  side1DisplayScores: DltcDisplayScore[];
  side2DisplayScores: DltcDisplayScore[];
};

type DltcTeamStanding = {
  teamImplementationId: string;
  teamId: string;
  teamName: string;
  position: number;
  played: number;
};

type DltcDraw = {
  id: string;
  phaseNumber: number;
  drawNumber: number;
  fixtures: DltcFixture[] | null;
  teamStandings: DltcTeamStanding[] | null;
};

type DltcPhase = {
  phaseType: string;
  draws: DltcDraw[];
};

type DltcEventView = {
  id: string;
  competitionName: string;
  name: string;
  phases: DltcPhase[];
};

type EnrichmentRow = {
  seeded_slug: string;
  dltc_id: string;
  dltc_name: string;
};

type ParsedFixture = {
  sourceFixtureId: string;
  eventId: string;
  competitionName: string;
  eventName: string;
  drawNumber: number;
  side1Name: string;
  side2Name: string;
  club1Id: string;
  club2Id: string;
  locationClubId: string;
  location: string;
  fixtureDate: string | null;
  score1: number | null;
  score2: number | null;
  rawData: DltcFixture & { eventId?: string };
};

type SyncSummary = {
  timestamp: string;
  seasonsScraped: number;
  leaguePagesFound: number;
  eventIdsDiscovered: number;
  eventsFetched: number;
  fixturesExtracted: number;
  fixturesUpserted: number;
  participationsUpserted: number;
  unmatchedClubIds: string[];
  errors: string[];
};

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const NO_CACHE = args.includes('--no-cache');
const SEASONS_FLAG = args.indexOf('--seasons');
const SEASONS_COUNT =
  SEASONS_FLAG >= 0 ? parseInt(args[SEASONS_FLAG + 1], 10) || 3 : 3;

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
    .replace(/_+/g, '_');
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

async function fetchWithCache(
  url: string,
  ext: string,
): Promise<string> {
  const cacheFile = resolve(CACHE_DIR, cacheKeyForUrl(url) + ext);

  if (await isCacheFresh(cacheFile)) {
    return readFile(cacheFile, 'utf8');
  }

  await sleep(REQUEST_DELAY_MS);
  const resp = await fetch(url, { headers: FETCH_HEADERS });
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  const body = await resp.text();
  await writeFile(cacheFile, body, 'utf8');
  return body;
}

function parseRubbersWon(
  displayScores: DltcDisplayScore[] | undefined,
): number | null {
  if (!displayScores) return null;
  const rubbers = displayScores.find((s) => s.scoreType === 1);
  return rubbers ? parseInt(rubbers.value, 10) : null;
}

function determineResult(
  scoreFor: number,
  scoreAgainst: number,
): 'win' | 'loss' | 'draw' {
  if (scoreFor > scoreAgainst) return 'win';
  if (scoreFor < scoreAgainst) return 'loss';
  return 'draw';
}

function seasonFromComp(comp: string): number {
  const m = comp.match(/(20\d{2})/);
  return m ? parseInt(m[1], 10) : new Date().getFullYear();
}

function leagueIdForComp(comp: string): string {
  // Strip year prefix: "2026 Mens Summer League" → "Mens Summer League"
  const stripped = comp.replace(/^\d{4}\s+/, '');
  if (DLTC_LEAGUE_IDS[stripped]) return DLTC_LEAGUE_IDS[stripped];
  // Fallback: try matching by keyword
  for (const [key, id] of Object.entries(DLTC_LEAGUE_IDS)) {
    if (stripped.toLowerCase().includes(key.toLowerCase())) return id;
  }
  // Last resort: men's or women's winter
  if (/women|ladies/i.test(comp)) return DLTC_LEAGUE_IDS["Women's Winter League"];
  return DLTC_LEAGUE_IDS['Mens Winter League'];
}

// ---------------------------------------------------------------------------
// Step 1: Discover event IDs from archive HTML
// ---------------------------------------------------------------------------

async function discoverLeaguePageUrls(): Promise<string[]> {
  console.log('[scraper] Fetching archive index...');
  const html = await fetchWithCache(DLTC_ARCHIVE_URL, '.html');
  const $ = cheerio.load(html);

  const currentYear = new Date().getFullYear();
  const minYear = currentYear - SEASONS_COUNT + 1;

  const leagueUrls = new Set<string>();

  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    if (!href) return;
    if (!href.includes('archive/2014-2013-league-results/')) return;

    // Match league page URLs like /2026-2/2026-winter-league-men/
    const yearMatch = href.match(/\/(\d{4})-2\//);
    if (!yearMatch) return;

    const year = parseInt(yearMatch[1], 10);
    if (year < minYear || year > currentYear) return;

    // Only include specific league pages (not season index pages)
    const segments = href.replace(/\/$/, '').split('/');
    const lastSegment = segments[segments.length - 1];
    if (lastSegment === `${year}-2`) return; // skip season index

    leagueUrls.add(href);
  });

  console.log(
    `[scraper] Found ${leagueUrls.size} league pages across ${SEASONS_COUNT} seasons (${minYear}-${currentYear})`,
  );
  return Array.from(leagueUrls);
}

async function discoverEventIds(
  leaguePageUrls: string[],
): Promise<string[]> {
  const eventIds = new Set<string>();

  for (const url of leaguePageUrls) {
    try {
      const html = await fetchWithCache(url, '.html');
      const $ = cheerio.load(html);

      $('a[href]').each((_, el) => {
        const href = $(el).attr('href');
        if (!href) return;
        const match = href.match(
          /dltcdirectory\.net\/event-item-view\/([a-f0-9]{24})(?:\/|$)/,
        );
        if (match) eventIds.add(match[1]);
      });
    } catch (err) {
      console.warn(
        `[scraper] Warning: failed to fetch league page ${url}: ${err}`,
      );
    }
  }

  console.log(
    `[scraper] Discovered ${eventIds.size} unique event IDs`,
  );
  return Array.from(eventIds);
}

// ---------------------------------------------------------------------------
// Step 2: Fetch eventView data
// ---------------------------------------------------------------------------

async function fetchEventView(
  eventId: string,
): Promise<DltcEventView | null> {
  const url = `${DLTC_API_BASE}/eventView/${eventId}`;
  try {
    const body = await fetchWithCache(url, '.json');
    return JSON.parse(body) as DltcEventView;
  } catch (err) {
    console.warn(
      `[scraper] Warning: failed to fetch eventView ${eventId}: ${err}`,
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Step 3: Extract fixtures
// ---------------------------------------------------------------------------

function extractFixtures(event: DltcEventView): ParsedFixture[] {
  const fixtures: ParsedFixture[] = [];

  for (const phase of event.phases ?? []) {
    for (const draw of phase.draws ?? []) {
      for (const fix of draw.fixtures ?? []) {
        if (fix.side1Bye || fix.side2Bye) continue;
        if (!fix.isSubmitted) continue;

        const score1 = parseRubbersWon(fix.side1DisplayScores);
        const score2 = parseRubbersWon(fix.side2DisplayScores);

        if (score1 === null || score2 === null) continue;

        const fixtureDate = fix.fixtureDateTime
          ? fix.fixtureDateTime.slice(0, 10)
          : null;

        fixtures.push({
          sourceFixtureId: fix.id,
          eventId: event.id,
          competitionName: event.competitionName,
          eventName: event.name,
          drawNumber: draw.drawNumber,
          side1Name: fix.side1Name,
          side2Name: fix.side2Name,
          club1Id: fix.club1Id,
          club2Id: fix.club2Id,
          locationClubId: fix.locationClubId,
          location: fix.location,
          fixtureDate,
          score1,
          score2,
          rawData: { ...fix, eventId: event.id },
        });
      }
    }
  }

  return fixtures;
}

// ---------------------------------------------------------------------------
// Step 3b: Extract league-phase fixtures via leagueTeamView
// ---------------------------------------------------------------------------

type LeagueTeamFixture = {
  id: string;
  team1Name: string;
  team2Name: string;
  club1Id: string;
  club2Id: string;
  locationClubId: string;
  location: string;
  fixtureDateTime: string | null;
  isSubmitted: boolean;
  score: { score: string } | null;
};

async function extractLeagueFixtures(
  event: DltcEventView,
): Promise<ParsedFixture[]> {
  const fixtures: ParsedFixture[] = [];
  const seenFixtureIds = new Set<string>();

  for (const phase of event.phases ?? []) {
    if (phase.phaseType !== 'league') continue;

    for (const draw of phase.draws ?? []) {
      if (!draw.teamStandings || draw.teamStandings.length === 0) continue;

      // Fetch fixtures for the first team — leagueTeamView returns full
      // fixture details including both team names, scores, and club IDs.
      const team = draw.teamStandings[0];
      const url = `${DLTC_API_BASE}/leagueTeamView/${draw.id}/${team.teamImplementationId}`;

      let teamFixtures: LeagueTeamFixture[];
      try {
        const body = await fetchWithCache(url, '.json');
        teamFixtures = JSON.parse(body) as LeagueTeamFixture[];
      } catch {
        continue;
      }

      for (const tf of teamFixtures) {
        if (seenFixtureIds.has(tf.id)) continue;
        seenFixtureIds.add(tf.id);

        if (!tf.isSubmitted) continue;

        // Parse rubbers from score string: "28-55,2-8,1-4" → middle pair "2-8"
        let score1: number | null = null;
        let score2: number | null = null;
        if (tf.score?.score) {
          const parts = tf.score.score.split(',');
          if (parts.length >= 2) {
            const rubbers = parts[1].trim().split('-');
            score1 = parseInt(rubbers[0], 10);
            score2 = parseInt(rubbers[1], 10);
          }
        }

        if (score1 === null || score2 === null) continue;

        const fixtureDate = tf.fixtureDateTime?.slice(0, 10) ?? null;

        fixtures.push({
          sourceFixtureId: tf.id,
          eventId: event.id,
          competitionName: event.competitionName,
          eventName: event.name,
          drawNumber: draw.drawNumber,
          side1Name: tf.team1Name,
          side2Name: tf.team2Name,
          club1Id: tf.club1Id || '',
          club2Id: tf.club2Id || '',
          locationClubId: tf.locationClubId || '',
          location: tf.location || '',
          fixtureDate,
          score1,
          score2,
          rawData: {
            id: tf.id,
            eventId: event.id,
            fixtureNumber: 0,
            side1Name: tf.team1Name,
            side2Name: tf.team2Name,
            side1Bye: false,
            side2Bye: false,
            club1Id: tf.club1Id || '',
            club2Id: tf.club2Id || '',
            locationClubId: tf.locationClubId || '',
            location: tf.location || '',
            fixtureDateTime: fixtureDate || '',
            isSubmitted: true,
            side1DisplayScores: [],
            side2DisplayScores: [],
          },
        });
      }
    }
  }

  return fixtures;
}

// ---------------------------------------------------------------------------
// Step 4: Club matching
// ---------------------------------------------------------------------------

async function loadClubMapping(): Promise<Map<string, string>> {
  const raw = await readFile(ENRICHMENT_PATH, 'utf8');
  const rows: EnrichmentRow[] = JSON.parse(raw);
  const map = new Map<string, string>();
  for (const r of rows) {
    if (r.dltc_id) map.set(r.dltc_id, r.seeded_slug);
  }
  console.log(
    `[scraper] Loaded ${map.size} DLTC→slug mappings from enrichment`,
  );
  return map;
}

async function loadClubUuids(
  supabase: SupabaseClient,
  slugs: string[],
): Promise<Map<string, string>> {
  if (slugs.length === 0) return new Map();

  const { data, error } = await supabase
    .from('clubs')
    .select('id, slug')
    .in('slug', slugs);

  if (error) throw new Error(`Failed to load club UUIDs: ${error.message}`);

  const map = new Map<string, string>();
  for (const c of data ?? []) {
    map.set(c.slug, c.id);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Step 5: DB upsert
// ---------------------------------------------------------------------------

async function upsertParticipation(
  supabase: SupabaseClient,
  clubId: string,
  leagueId: string,
  teamName: string,
  division: string,
  seasonYear: number,
): Promise<string | null> {
  // Check if participation exists
  const { data: existing } = await supabase
    .from('club_league_participations')
    .select('id')
    .eq('club_id', clubId)
    .eq('league_id', leagueId)
    .eq('team_name', teamName)
    .eq('season_year', seasonYear)
    .maybeSingle();

  if (existing) return existing.id;

  const { data: inserted, error } = await supabase
    .from('club_league_participations')
    .insert({
      club_id: clubId,
      league_id: leagueId,
      team_name: teamName,
      division,
      season_year: seasonYear,
    })
    .select('id')
    .single();

  if (error) {
    console.warn(
      `[scraper] Warning: failed to upsert participation ${teamName}: ${error.message}`,
    );
    return null;
  }
  return inserted.id;
}

async function upsertFixtureRow(
  supabase: SupabaseClient,
  participationId: string,
  opponentName: string,
  opponentClubId: string | null,
  fixtureDate: string | null,
  location: string,
  locationClubId: string | null,
  isHome: boolean | null,
  scoreFor: number,
  scoreAgainst: number,
  result: string,
  sourceFixtureId: string,
  rawData: DltcFixture,
): Promise<boolean> {
  const row = {
    participation_id: participationId,
    opponent_name: opponentName,
    opponent_club_id: opponentClubId,
    fixture_date: fixtureDate,
    location,
    location_club_id: locationClubId,
    is_home: isHome,
    score_for: scoreFor,
    score_against: scoreAgainst,
    result,
    source_fixture_id: sourceFixtureId,
    raw_data: rawData,
  };

  const { error } = await supabase
    .from('league_fixtures')
    .upsert(row, { onConflict: 'source_fixture_id' });

  if (error) {
    console.warn(
      `[scraper] Warning: failed to upsert fixture ${sourceFixtureId}: ${error.message}`,
    );
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Step 6: Main orchestration
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  console.log('[scraper] DLTC Fixture Scraper');
  console.log(`[scraper] Mode: ${DRY_RUN ? 'DRY RUN' : 'LIVE'}`);
  console.log(`[scraper] Seasons: ${SEASONS_COUNT}`);
  console.log(`[scraper] Cache: ${NO_CACHE ? 'disabled' : 'enabled (24h TTL)'}`);
  console.log('');

  const summary: SyncSummary = {
    timestamp: new Date().toISOString(),
    seasonsScraped: SEASONS_COUNT,
    leaguePagesFound: 0,
    eventIdsDiscovered: 0,
    eventsFetched: 0,
    fixturesExtracted: 0,
    fixturesUpserted: 0,
    participationsUpserted: 0,
    unmatchedClubIds: [],
    errors: [],
  };

  // 1. Discover event IDs from archive + current season page
  const leagueUrls = await discoverLeaguePageUrls();
  summary.leaguePagesFound = leagueUrls.length;

  const eventIds = await discoverEventIds(leagueUrls);

  // Also discover events from the current season page (summer leagues not yet on archive)
  try {
    const currentHtml = await fetchWithCache(DLTC_CURRENT_SEASON_URL, '.html');
    const $c = cheerio.load(currentHtml);
    let added = 0;
    $c('a[href]').each((_, el) => {
      const href = $c(el).attr('href');
      if (!href) return;
      const match = href.match(
        /dltcdirectory\.net\/event-item-view\/([a-f0-9]{24})(?:\/|$)/,
      );
      if (match && !eventIds.includes(match[1])) {
        eventIds.push(match[1]);
        added++;
      }
    });
    if (added > 0) {
      console.log(`[scraper] Discovered ${added} additional events from current season page`);
    }
  } catch {
    // Current season page may not exist
  }

  summary.eventIdsDiscovered = eventIds.length;

  // 2. Fetch all events and extract fixtures (knockout + league phase)
  const allFixtures: ParsedFixture[] = [];
  let leaguePhaseCount = 0;

  for (const eventId of eventIds) {
    const event = await fetchEventView(eventId);
    if (!event) {
      summary.errors.push(`Failed to fetch event ${eventId}`);
      continue;
    }
    summary.eventsFetched++;

    // Knockout fixtures (from eventView directly)
    const knockoutFixtures = extractFixtures(event);
    allFixtures.push(...knockoutFixtures);

    // League-phase fixtures (via leagueTeamView + teamVsFixture)
    const leagueFixtures = await extractLeagueFixtures(event);
    allFixtures.push(...leagueFixtures);
    leaguePhaseCount += leagueFixtures.length;
  }

  summary.fixturesExtracted = allFixtures.length;
  console.log(
    `\n[scraper] Extracted ${allFixtures.length} submitted fixtures from ${summary.eventsFetched} events (${leaguePhaseCount} league-phase, ${allFixtures.length - leaguePhaseCount} knockout)`,
  );

  // 3. Load club mapping
  const dltcToSlug = await loadClubMapping();

  // Collect all unique DLTC club IDs referenced in fixtures
  const allDltcClubIds = new Set<string>();
  for (const f of allFixtures) {
    if (f.club1Id) allDltcClubIds.add(f.club1Id);
    if (f.club2Id) allDltcClubIds.add(f.club2Id);
    if (f.locationClubId) allDltcClubIds.add(f.locationClubId);
  }

  // Identify unmatched clubs
  const unmatchedIds = new Set<string>();
  for (const id of allDltcClubIds) {
    if (!dltcToSlug.has(id)) unmatchedIds.add(id);
  }
  summary.unmatchedClubIds = Array.from(unmatchedIds);

  if (unmatchedIds.size > 0) {
    console.log(
      `[scraper] ${unmatchedIds.size} DLTC club IDs unmatched: ${Array.from(unmatchedIds).join(', ')}`,
    );
  }

  if (DRY_RUN) {
    console.log('\n[scraper] DRY RUN — skipping DB upserts');
    console.log(`[scraper] Would upsert fixtures for ${allFixtures.length} matches`);

    // Show sample
    for (const f of allFixtures.slice(0, 5)) {
      const slug1 = dltcToSlug.get(f.club1Id) ?? '???';
      const slug2 = dltcToSlug.get(f.club2Id) ?? '???';
      console.log(
        `  ${f.side1Name} (${slug1}) ${f.score1}-${f.score2} ${f.side2Name} (${slug2}) [${f.competitionName} ${f.eventName}]`,
      );
    }

    await writeFile(SUMMARY_PATH, JSON.stringify(summary, null, 2) + '\n', 'utf8');
    console.log(`\n[scraper] Summary written to ${SUMMARY_PATH}`);
    return;
  }

  // 4. Connect to Supabase
  const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const supabaseKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.VITE_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.error(
      '[scraper] ERROR: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY env vars required',
    );
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, supabaseKey);

  // Load club UUIDs for all matched slugs
  const matchedSlugs = Array.from(new Set(dltcToSlug.values()));
  const slugToUuid = await loadClubUuids(supabase, matchedSlugs);
  console.log(`[scraper] Loaded ${slugToUuid.size} club UUIDs from DB`);

  // Build dltcId -> UUID map for fast lookup
  const dltcIdToUuid = new Map<string, string>();
  for (const [dltcId, slug] of dltcToSlug) {
    const uuid = slugToUuid.get(slug);
    if (uuid) dltcIdToUuid.set(dltcId, uuid);
  }

  // Cache for participation IDs
  const participationCache = new Map<string, string>();

  // Build team name → club UUID lookup for league-phase fixtures (no club IDs)
  const teamNameToUuid = new Map<string, string>();
  for (const [dltcId, slug] of dltcToSlug) {
    const uuid = slugToUuid.get(slug);
    if (!uuid) continue;
    // Find the DLTC club name from enrichment
    const enrichment = JSON.parse(await readFile(ENRICHMENT_PATH, 'utf8')) as EnrichmentRow[];
    const row = enrichment.find((r) => r.dltc_id === dltcId);
    if (row) {
      // Map club name prefix to UUID (e.g. "St. Anne's Park" matches "St. Anne's Park 3")
      teamNameToUuid.set(row.dltc_name, uuid);
    }
  }

  function resolveClubUuid(
    teamName: string,
    dltcClubId: string,
  ): string | undefined {
    // Try DLTC ID first (knockout fixtures have these)
    if (dltcClubId) {
      const uuid = dltcIdToUuid.get(dltcClubId);
      if (uuid) return uuid;
    }
    // Fall back to team name matching (league-phase fixtures)
    for (const [clubName, uuid] of teamNameToUuid) {
      if (teamName.startsWith(clubName.replace(/ LTC$| TC$| Tennis Club$/i, ''))) {
        return uuid;
      }
    }
    // Try more aggressive matching — strip trailing team number
    const baseName = teamName.replace(/\s+\d+$/, '').trim();
    for (const [clubName, uuid] of teamNameToUuid) {
      const clubBase = clubName.replace(/ LTC$| TC$| Tennis Club$/i, '').trim();
      if (baseName === clubBase || baseName.startsWith(clubBase) || clubBase.startsWith(baseName)) {
        return uuid;
      }
    }
    return undefined;
  }

  // 5. Upsert fixtures
  for (const fix of allFixtures) {
    const club1Uuid = resolveClubUuid(fix.side1Name, fix.club1Id);
    const club2Uuid = resolveClubUuid(fix.side2Name, fix.club2Id);
    const locationUuid = fix.locationClubId ? dltcIdToUuid.get(fix.locationClubId) ?? null : null;

    // Skip if neither club is matched
    if (!club1Uuid && !club2Uuid) continue;

    const seasonYear = seasonFromComp(fix.competitionName);
    const leagueId = leagueIdForComp(fix.competitionName);
    const isKnockout = fix.rawData.side1DisplayScores?.length > 0;
    const division = isKnockout
      ? `${fix.eventName} — Playoff`
      : `${fix.eventName} — Section ${fix.drawNumber}`;

    // Side 1 perspective
    if (club1Uuid) {
      const partKey = `${club1Uuid}:${leagueId}:${fix.side1Name}:${seasonYear}`;
      let partId = participationCache.get(partKey);

      if (!partId) {
        partId =
          (await upsertParticipation(
            supabase,
            club1Uuid,
            leagueId,
            fix.side1Name,
            division,
            seasonYear,
          )) ?? undefined;
        if (partId) {
          participationCache.set(partKey, partId);
          summary.participationsUpserted++;
        }
      }

      if (partId) {
        const isHome = locationUuid === club1Uuid ? true : locationUuid === club2Uuid ? false : null;
        const ok = await upsertFixtureRow(
          supabase,
          partId,
          fix.side2Name,
          club2Uuid ?? null,
          fix.fixtureDate,
          fix.location,
          locationUuid,
          isHome,
          fix.score1!,
          fix.score2!,
          determineResult(fix.score1!, fix.score2!),
          `${fix.sourceFixtureId}-s1`,
          fix.rawData,
        );
        if (ok) summary.fixturesUpserted++;
      }
    }

    // Side 2 perspective
    if (club2Uuid) {
      const partKey = `${club2Uuid}:${leagueId}:${fix.side2Name}:${seasonYear}`;
      let partId = participationCache.get(partKey);

      if (!partId) {
        partId =
          (await upsertParticipation(
            supabase,
            club2Uuid,
            leagueId,
            fix.side2Name,
            division,
            seasonYear,
          )) ?? undefined;
        if (partId) {
          participationCache.set(partKey, partId);
          summary.participationsUpserted++;
        }
      }

      if (partId) {
        const isHome = locationUuid === club2Uuid ? true : locationUuid === club1Uuid ? false : null;
        const ok = await upsertFixtureRow(
          supabase,
          partId,
          fix.side1Name,
          club1Uuid ?? null,
          fix.fixtureDate,
          fix.location,
          locationUuid,
          isHome,
          fix.score2!,
          fix.score1!,
          determineResult(fix.score2!, fix.score1!),
          `${fix.sourceFixtureId}-s2`,
          fix.rawData,
        );
        if (ok) summary.fixturesUpserted++;
      }
    }
  }

  // 6. Summary
  console.log('\n=== DLTC Fixture Sync Summary ===');
  console.log(`Events fetched:           ${summary.eventsFetched}`);
  console.log(`Fixtures extracted:       ${summary.fixturesExtracted}`);
  console.log(`Participations upserted:  ${summary.participationsUpserted}`);
  console.log(`Fixture rows upserted:    ${summary.fixturesUpserted}`);
  console.log(`Unmatched DLTC clubs:     ${summary.unmatchedClubIds.length}`);
  console.log(`Errors:                   ${summary.errors.length}`);

  await writeFile(SUMMARY_PATH, JSON.stringify(summary, null, 2) + '\n', 'utf8');
  console.log(`\n[scraper] Summary written to ${SUMMARY_PATH}`);
}

// ---------------------------------------------------------------------------
// Entry
// ---------------------------------------------------------------------------

// Load .env.local for local runs
if (existsSync(resolve(__dirname, '../.env.local'))) {
  const { config } = await import('dotenv');
  config({ path: resolve(__dirname, '../.env.local') });
}

main().catch((err) => {
  console.error('[scraper] FATAL:', err);
  process.exit(1);
});
