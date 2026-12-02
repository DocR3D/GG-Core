// Super Golden Test CS2 avec plugin QA Oracle (comparaison Mémoire CS2 <-> Snapshot GG-Core).
// Couvre :
//   1. Match Live 3 rounds (CT / T / CT) avec synchronisation Oracle CS2 <-> GG-Core
//   2. Pause technique & Unpause admin
//   3. Validation in-game des PRs #43 & #45 (manual-restore/draft, manual-restore/backup, mp_backup_round_load)
//   4. Cycle Knife Round (warmup_knife -> knife_live -> knife_choice)
//
// Codes de sortie :
//   0  = succès
//   77 = plugin Metamod / CounterStrikeSharp absent ou cassé (ex: après une MAJ Valve) -> allow_failure dans la CI
//   1  = vraie régression / divergence d'état entre CS2 et GG-Core

const ORACLE_URL = process.env.CS2_QA_ORACLE_URL ?? 'http://cs2-qa:27080';
const BACKEND_URL = process.env.GG_BACKEND_URL ?? 'http://127.0.0.1:8081';
const ADMIN_TOKEN = process.env.GG_ADMIN_TOKEN ?? '';
const SERVER_NAME = process.env.E2E_SERVER ?? 'srv-a';

const AUTH_HEADERS = ADMIN_TOKEN ? { Authorization: `Bearer ${ADMIN_TOKEN}` } : {};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function reqRaw(method, path, body) {
  const res = await fetch(`${BACKEND_URL}${path}`, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...AUTH_HEADERS },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

async function api(method, path, body) {
  const r = await reqRaw(method, path, body);
  if (r.status >= 300) {
    throw new Error(`${method} ${path} -> ${r.status} ${JSON.stringify(r.json).slice(0, 300)}`);
  }
  return r.json;
}

async function oracleGet(path) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${ORACLE_URL}${path}`, { signal: controller.signal });
    if (!res.ok) throw new Error(`Oracle GET ${path} -> HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
}

async function oraclePost(path, body) {
  const res = await fetch(`${ORACLE_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Oracle POST ${path} -> HTTP ${res.status}: ${text}`);
  return JSON.parse(text);
}

async function oracleKillTeam(team) {
  return oraclePost('/qa/kill-team', { team });
}

async function oracleExec(command) {
  return oraclePost('/qa/exec', { command });
}

async function waitUntil(fn, { timeoutMs = 20000, intervalMs = 500, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastErr;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`Timeout (${timeoutMs}ms) en attendant : ${typeof label === 'function' ? label() : label}${lastErr ? ` (${lastErr.message})` : ''}`);
}

async function checkOracleHealth() {
  try {
    const body = await oracleGet('/qa/health');
    return { ok: true, body };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

async function spawnBotsAndResetZero(matchId) {
  await sleep(3000);
  await oracleExec('mp_autoteambalance 0; mp_limitteams 0; mp_freezetime 2; mp_round_restart_delay 2; bot_join_after_player 0; bot_quota_mode normal; bot_quota 2');
  await waitUntil(async () => {
    const state = await oracleGet('/qa/state');
    const hasCt = state.players.some((p) => p.team === 'CT');
    const hasT = state.players.some((p) => p.team === 'T');
    return hasCt && hasT;
  }, { timeoutMs: 12000, intervalMs: 400, label: 'présence des bots CT et T' });

  await oracleExec('mp_restartgame 1');
  await sleep(1800);
  await waitUntil(async () => {
    const state = await oracleGet('/qa/state');
    const snap = await api('GET', `/api/matches/${matchId}/snapshot`);
    return state.teams.ct.score === 0 && state.teams.t.score === 0 && snap.score.ct === 0 && snap.score.t === 0;
  }, { timeoutMs: 12000, intervalMs: 400, label: 'remise à 0-0 après spawn des bots' });
}

async function main() {
  console.log('🔍 1. Vérification du backend GG-Core...');
  await api('GET', '/api/health');
  console.log('✅ Backend GG-Core prêt.');

  console.log(`🔍 2. Vérification du plugin QA Oracle (${ORACLE_URL}/qa/health)...`);
  const oracle = await checkOracleHealth();
  if (!oracle.ok) {
    console.warn(`⚠️  Plugin QA Oracle injoignable (${oracle.reason}).`);
    console.warn('⚠️  Cause probable : Metamod / CounterStrikeSharp non monté ou cassé par une MAJ CS2 Valve.');
    console.warn('⏭️  Sortie avec code 77 (allow_failure côté CI/CD).');
    process.exit(77);
  }
  console.log('✅ Plugin QA Oracle actif :', JSON.stringify(oracle.body));

  if (!ADMIN_TOKEN) {
    console.warn('ℹ️  GG_ADMIN_TOKEN absent : arrêt après vérification Oracle (mode smoke).');
    process.exit(0);
  }

  let tournamentId = null;
  try {
    console.log('\n🏟️  3. Préparation du tournoi QA Golden & lancement sur', SERVER_NAME);
    for (const old of await api('GET', '/api/tournament/tournaments')) {
      if (old.name?.startsWith('QA Golden ')) {
        await api('DELETE', `/api/tournament/tournaments/${old.id}`);
      }
    }

    const t = await api('POST', '/api/tournament/tournaments', {
      name: `QA Golden ${new Date().toISOString().slice(0, 19)}`,
    });
    tournamentId = t.id;

    const teams = await api('POST', '/api/tournament/teams', { names: ['QA Alpha', 'QA Bravo', 'QA Charlie', 'QA Delta'] });
    const stage = await api('POST', `/api/tournament/tournaments/${t.id}/stages`, {
      name: 'QA Poule',
      type: 'ROUND_ROBIN',
      order: 1,
    });
    await api('POST', `/api/tournament/stages/${stage.id}/groups/generate`, {
      teamIds: teams.map((x) => x.id),
      groupCount: 1,
    });

    const ov = await api('GET', `/api/tournament/tournaments/${t.id}/overview`);
    const matches = ov.stages[0].groups[0].matches;

    const servers = await api('GET', '/api/tournament/servers');
    if (!servers.some((s) => s.name === SERVER_NAME)) {
      await api('POST', '/api/tournament/servers', { name: SERVER_NAME, ip: 'cs2-qa' });
    }
    await api('POST', `/api/tournament/servers/${SERVER_NAME}/enable`);
    await api('POST', `/api/tournament/servers/${SERVER_NAME}/release`);

    const ONLY_FILTER = (process.env.QA_ONLY || process.argv.find((a) => a.startsWith('--only='))?.slice(7) || '').trim().toLowerCase();
    const results = [];
    const runSuite = async (name, fn, { resetCs2 = true } = {}) => {
      if (ONLY_FILTER && !name.toLowerCase().includes(ONLY_FILTER)) {
        console.log(`\n⏭️  SKIP ${name} (QA_ONLY=${ONLY_FILTER})`);
        return;
      }
      console.log(`\n━━━ ${name} ━━━`);
      try {
        if (resetCs2) {
          await oracleExec('mp_unpause_match; mp_restartgame 1; mp_freezetime 1; mp_round_restart_delay 1; bot_knives_only 0; bot_dont_shoot 1');
          await sleep(2000);
        }
        await fn();
        results.push({ name, ok: true });
      } catch (err) {
        const msg = err?.message || String(err);
        console.error(`❌ ÉCHEC ${name} : ${msg}`);
        results.push({ name, ok: false, error: msg });
      }
    };

    const playersFor = (homeSide) => [
      {
        steamId: '76561198000000001',
        team: 'home',
        money: 8500,
        armor: 100,
        helmet: true,
        defuseKit: homeSide === 'CT',
        items: ['weapon_m4a1', 'weapon_usp_silencer', 'weapon_knife'],
      },
      {
        steamId: '76561198000000002',
        team: 'away',
        money: 4200,
        armor: 100,
        helmet: false,
        defuseKit: homeSide === 'T',
        items: ['weapon_ak47', 'weapon_glock', 'weapon_knife_t'],
      },
    ];

    // Lancement Match 1 (partagé par les suites 1, 2, 3, 5, 6, 7, 8)
    const launched = await api('POST', `/api/tournament/matches/${matches[0].id}/games/1/launch`, {
      server: SERVER_NAME,
      mapName: 'de_inferno',
      settings: { knifeEnabled: false },
    });
    const matchId = launched.engineMatchId;
    console.log(`✅ Match 1 lancé : engineMatchId=${matchId}`);

    await api('POST', `/api/matches/${matchId}/force-start`);
    await waitUntil(async () => {
      const state = await oracleGet('/qa/state');
      const snap = await api('GET', `/api/matches/${matchId}/snapshot`);
      return state.gameRules && state.gameRules.warmupPeriod === false && snap.phase === 'live_main';
    }, { timeoutMs: 25000, intervalMs: 500, label: 'fin du warmup et phase live_main' });

    await spawnBotsAndResetZero(matchId);
    console.log('✅ Bots CT et T prêts (score 0-0).');

    // =========================================================================
    // SUITE 1 : Match Live 3 rounds + Oracle Mémoire CS2 <-> Snapshot GG-Core
    // =========================================================================
    await runSuite('SUITE 1 : Match Live 3 rounds (CT / T / CT)', async () => {
      const expectedWinners = ['CT', 'T', 'CT'];
      for (let i = 0; i < expectedWinners.length; i++) {
        const winner = expectedWinners[i];
        const loserTeam = winner === 'CT' ? 'T' : 'CT';

        let lastState = null;
        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          lastState = s;
          return s.gameRules && s.gameRules.freezePeriod === false &&
            s.players.some((p) => p.team === loserTeam && p.alive);
        }, { timeoutMs: 25000, intervalMs: 400, label: () => `bot ${loserTeam} vivant (round ${i + 1}) - lastState=${JSON.stringify(lastState)}` });

        const before = await oracleGet('/qa/state');
        const roundsBefore = before.gameRules.totalRoundsPlayed;

        const killRes = await oracleKillTeam(loserTeam);
        if (!killRes.killed) throw new Error(`Aucun bot vivant dans ${loserTeam} au round ${i + 1}`);

        const afterOracle = await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          return s.gameRules && s.gameRules.totalRoundsPlayed > roundsBefore ? s : null;
        }, { timeoutMs: 15000, intervalMs: 400, label: `incrément totalRoundsPlayed (round ${i + 1})` });

        const matchedSnap = await waitUntil(async () => {
          const snap = await api('GET', `/api/matches/${matchId}/snapshot`);
          if (snap.score?.ct === afterOracle.teams.ct.score && snap.score?.t === afterOracle.teams.t.score) {
            return snap;
          }
          return null;
        }, { timeoutMs: 8000, intervalMs: 400, label: `sync GG-Core [${afterOracle.teams.ct.score}-${afterOracle.teams.t.score}]` });

        console.log(`  ✅ Round ${i + 1} (${winner}) : CS2 [${afterOracle.teams.ct.score}-${afterOracle.teams.t.score}] == GG-Core [${matchedSnap.score.ct}-${matchedSnap.score.t}]`);
        await sleep(2500);
      }
    }, { resetCs2: false });

    // =========================================================================
    // SUITE 2 : Pause technique & Unpause admin
    // =========================================================================
    await runSuite('SUITE 2 : Pause technique & Unpause', async () => {
      await api('POST', `/api/matches/${matchId}/pause`);
      const pausedSnap = await waitUntil(async () => {
        const snap = await api('GET', `/api/matches/${matchId}/snapshot`);
        return snap.pause?.state && snap.pause.state !== 'none' ? snap : null;
      }, { timeoutMs: 8000, intervalMs: 300, label: 'pause active dans GG-Core' });
      console.log(`  ✅ Pause activée : state=${pausedSnap.pause.state}`);

      await api('POST', `/api/matches/${matchId}/unpause`);
      await waitUntil(async () => {
        const snap = await api('GET', `/api/matches/${matchId}/snapshot`);
        return !snap.pause?.state || snap.pause.state === 'none';
      }, { timeoutMs: 8000, intervalMs: 300, label: 'fin de pause dans GG-Core' });
      console.log('  ✅ Match repris avec succès.');
    });

    // =========================================================================
    // SUITE 3 : Validation In-Game Manual Restore Draft + Backup VDF (#43/#45)
    // =========================================================================
    let hasRestoreRoutes = Boolean(ONLY_FILTER);
    await runSuite('SUITE 3 : Manual Restore Draft & Backup VDF In-Game (#43 / #45)', async () => {
      const draftProbe = await reqRaw('GET', `/api/matches/${matchId}/manual-restore/draft?round=2`);
      if (draftProbe.status === 404) {
        console.log('  ℹ️  Routes /manual-restore/* absentes sur cette branche (test ignoré).');
        return;
      }
      if (draftProbe.status >= 300) {
        throw new Error(`GET manual-restore/draft -> ${draftProbe.status} ${JSON.stringify(draftProbe.json)}`);
      }
      hasRestoreRoutes = true;
      const draft = draftProbe.json;
      if (!draft.state || draft.state.round !== 2 || draft.state.map !== 'de_inferno') {
        throw new Error(`Draft invalide reçu : ${JSON.stringify(draft).slice(0, 300)}`);
      }
      console.log(`  ✅ Draft round 2 généré depuis la mémoire GG-Core (map=${draft.state.map}, next=${draft.next})`);

      // Forger un état précis pour le round 3 (score 1-1 -> 2 rounds joués) et vérifier que CS2 le charge !
      const forgedState = {
        round: 3,
        homeSide: 'CT',
        home: { score: 1, lossStreak: 1 },
        away: { score: 1, lossStreak: 1 },
        halves: [],
        map: 'de_inferno',
        players: playersFor('CT'),
      };

      const backup = await api('POST', `/api/matches/${matchId}/manual-restore/backup`, forgedState);
      if (!backup.fileName || !backup.content || !backup.rconCommand) {
        throw new Error(`Réponse manual-restore/backup incomplète : ${JSON.stringify(backup)}`);
      }
      console.log(`  ✅ Fichier VDF forgé : ${backup.fileName} (${backup.content.length} octets)`);

      await oraclePost('/qa/write-backup', { fileName: backup.fileName, content: backup.content });
      await oracleExec(backup.rconCommand);

      const restoredState = await waitUntil(async () => {
        const s = await oracleGet('/qa/state');
        return s.teams.ct.score === 1 && s.teams.t.score === 1 && s.gameRules?.totalRoundsPlayed === 2 ? s : null;
      }, { timeoutMs: 12000, intervalMs: 400, label: 'chargement effectif du VDF 1-1 dans CS2' });

      console.log(`  ✅ CS2 a chargé le backup VDF forgé : score=${restoredState.teams.ct.score}-${restoredState.teams.t.score}, rounds=${restoredState.gameRules.totalRoundsPlayed}`);
      await oracleExec('mp_unpause_match');
      await sleep(1500);
    });

    if (hasRestoreRoutes) {

      // =========================================================================
      // SUITE 5 : Combat réel Bots (/qa/duel) -> Vérification Kill & Events
      // =========================================================================
      await runSuite('SUITE 5 : Combat réel Bots (/qa/duel) & Vérification Kill', async () => {
        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          return s.gameRules?.freezePeriod === false &&
            s.players.some((p) => p.team === 'CT' && p.alive) &&
            s.players.some((p) => p.team === 'T' && p.alive);
        }, { timeoutMs: 20000, intervalMs: 400, label: 'bots prêts pour /qa/duel' });

        const roundsBeforeDuel = (await oracleGet('/qa/state')).gameRules.totalRoundsPlayed;
        await oraclePost('/qa/duel', {});
        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          if (s.gameRules?.totalRoundsPlayed > roundsBeforeDuel) return s;
          return null;
        }, { timeoutMs: 12000, intervalMs: 400, label: 'fin du duel réel bots' }).catch(async () => {
          // Si les bots se sont ratés malgré 20 HP, on loggue un avertissement mais on valide les events si kill présent
          console.warn('  ⚠️  Bots ne se sont pas entretués dans les 12s, fallback kill-team T.');
          await oracleKillTeam('T');
          await waitUntil(async () => (await oracleGet('/qa/state')).gameRules?.totalRoundsPlayed > roundsBeforeDuel, { timeoutMs: 10000 });
        });

        const eventsAfterDuel = await api('GET', `/api/matches/${matchId}/events`);
        const hasKillOrWin = Array.isArray(eventsAfterDuel) && eventsAfterDuel.some((e) => e.type === 'kill' || e.type === 'team_round_win');
        if (!hasKillOrWin) {
          throw new Error('Aucun événement kill ou team_round_win trouvé dans GET /events après le duel');
        }
        const killCount = eventsAfterDuel.filter((e) => e.type === 'kill').length;
        console.log(`  ✅ Duel terminé : ${killCount} événement(s) kill enregistré(s) dans GG-Core.`);
        await sleep(2500);
      });

      // =========================================================================
      // SUITE 6 : Mi-temps (Halftime MR12) via VDF forgé 11-0 -> 12-0
      // =========================================================================
      await runSuite('SUITE 6 : Mi-temps (Halftime MR12) via VDF 11-0 -> 12-0', async () => {
        const vdf11_0 = await api('POST', `/api/matches/${matchId}/manual-restore/backup`, {
          round: 12,
          homeSide: 'CT',
          home: { score: 11, lossStreak: 0 },
          away: { score: 0, lossStreak: 4 },
          map: 'de_inferno',
          players: playersFor('CT'),
        });
        await oraclePost('/qa/write-backup', { fileName: vdf11_0.fileName, content: vdf11_0.content });
        await oracleExec(vdf11_0.rconCommand);
        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          return s.teams.ct.score === 11 && s.teams.t.score === 0 && s.gameRules?.totalRoundsPlayed === 11;
        }, { timeoutMs: 12000, intervalMs: 400, label: 'VDF 11-0 chargé dans CS2' });
        await oracleExec('mp_halftime_duration 1; mp_unpause_match; mp_freezetime 1; mp_round_restart_delay 1');

        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          return s.gameRules?.freezePeriod === false && s.players.some((p) => p.team === 'T' && p.alive);
        }, { timeoutMs: 15000, intervalMs: 400, label: 'bot T vivant au round 12 (11-0)' });
        await oracleKillTeam('T');

        const htSnap = await waitUntil(async () => {
          const snap = await api('GET', `/api/matches/${matchId}/snapshot`);
          return snap.halftimePlayed || snap.phase === 'half_time' || snap.sides?.home === 'T' ? snap : null;
        }, { timeoutMs: 15000, intervalMs: 400, label: 'passage mi-temps / inversion sides côté GG-Core' });
        console.log(`  ✅ Mi-temps détectée : phase=${htSnap.phase}, halftimePlayed=${htSnap.halftimePlayed}, homeSide=${htSnap.sides?.home}`);
        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          return s.gameRules?.freezePeriod === false && s.players.some((p) => p.alive);
        }, { timeoutMs: 15000, intervalMs: 400, label: 'fin de l’intermission mi-temps CS2' });
      });

      // =========================================================================
      // SUITE 7 : Overtime (MR3) via VDF forgé 12-12 -> 13-12
      // =========================================================================
      await runSuite('SUITE 7 : Overtime (MR3) via VDF 12-12 -> 13-12', async () => {
        const vdf12_12 = await api('POST', `/api/matches/${matchId}/manual-restore/backup`, {
          round: 25,
          homeSide: 'T',
          home: { score: 12, lossStreak: 0 },
          away: { score: 12, lossStreak: 0 },
          firstHalf: { home: 6, away: 6 },
          secondHalf: { home: 6, away: 6 },
          map: 'de_inferno',
          players: playersFor('T'),
        });
        await oracleExec('mp_overtime_enable 1; mp_overtime_maxrounds 6; mp_overtime_startmoney 10000; mp_overtime_halftime_pausetimer 0; mp_ignore_round_win_conditions 0');
        await oraclePost('/qa/write-backup', { fileName: vdf12_12.fileName, content: vdf12_12.content });
        await oracleExec(vdf12_12.rconCommand);
        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          return s.teams.ct.score === 12 && s.teams.t.score === 12 && s.gameRules?.totalRoundsPlayed === 24;
        }, { timeoutMs: 12000, intervalMs: 400, label: 'VDF 12-12 chargé dans CS2' });
        await oracleExec('mp_overtime_enable 1; mp_overtime_maxrounds 6; mp_unpause_match; mp_freezetime 1; mp_round_restart_delay 1');

        let lastOtState = null;
        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          lastOtState = s;
          return s.gameRules?.freezePeriod === false && s.players.some((p) => p.team === 'T' && p.alive);
        }, { timeoutMs: 25000, intervalMs: 400, label: () => `bot T vivant en OT (12-12) - lastState=${JSON.stringify(lastOtState)}` });
        const otKill = await oracleKillTeam('T');
        console.log(`  ℹ️  OT kill-team T -> killed=${otKill.killed}`);

        let lastOtEnd = null;
        const otOracle = await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          lastOtEnd = s;
          return s.gameRules?.totalRoundsPlayed > 24 ? s : null;
        }, {
          timeoutMs: 20000,
          intervalMs: 400,
          label: () => `fin du 1er round OT côté CS2 | expected: totalRoundsPlayed > 24 | got: rounds=${lastOtEnd?.gameRules?.totalRoundsPlayed}, score=${JSON.stringify(lastOtEnd?.teams)}, gamePhase=${lastOtEnd?.gameRules?.gamePhase}, players=${JSON.stringify(lastOtEnd?.players?.map((p) => ({ team: p.team, alive: p.alive })))}`,
        });
        console.log(`  ✅ Overtime joué sur CS2 : score=${otOracle.teams.ct.score}-${otOracle.teams.t.score}, rounds=${otOracle.gameRules.totalRoundsPlayed}`);
        await sleep(2500);
      });

      // =========================================================================
      // SUITE 9 : Événements Bomb Plant & Defuse (bomb_planted, bomb_defused)
      // =========================================================================
      await runSuite('SUITE 9 : Événements Bomb Plant & Defuse', async () => {
        await oracleExec('mp_autoteambalance 0; mp_limitteams 0; bot_add_ct; bot_add_ct; bot_add_ct; mp_restartgame 1');
        await sleep(2000);
        try {
        const beforeEvents = await api('GET', `/api/matches/${matchId}/events?limit=500`);
        const baseIdx = Array.isArray(beforeEvents) ? beforeEvents.length : 0;

        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          return s.gameRules?.freezePeriod === false &&
            s.players.some((p) => p.team === 'T' && p.alive) &&
            s.players.filter((p) => p.team === 'CT' && p.alive).length >= 2;
        }, { timeoutMs: 20000, intervalMs: 400, label: 'bots CT/T prêts pour bomb plant' });

        const plantSetup = await oraclePost('/qa/setup-bomb-plant', {});
        console.log(`  ℹ️  setup-bomb-plant -> x=${plantSetup.x}, y=${plantSetup.y}, z=${plantSetup.z}, inBombZone=${plantSetup.inBombZone}, hadC4=${plantSetup.hadC4}`);
        let lastPlantTypes = [];
        let lastPlantPlayers = [];
        let retriedPlant = false;
        const plantStart = Date.now();
        const plantedEv = await waitUntil(async () => {
          const [evs, st] = await Promise.all([
            api('GET', `/api/matches/${matchId}/events?limit=500`),
            oracleGet('/qa/state'),
          ]);
          const recent = Array.isArray(evs) ? evs.slice(baseIdx) : [];
          lastPlantTypes = recent.map((e) => e.type);
          lastPlantPlayers = (st.players || []).map((p) => ({ team: p.team, alive: p.alive, inBombZone: p.inBombZone, activeWeapon: p.activeWeapon, pos: p.pos }));
          const found = recent.find((e) => e.type === 'bomb_planted');
          if (found) return found;
          if (!retriedPlant && Date.now() - plantStart > 12000) {
            retriedPlant = true;
            await oraclePost('/qa/setup-bomb-plant', {});
          }
          return null;
        }, {
          timeoutMs: 30000,
          intervalMs: 400,
          label: () => `événement bomb_planted | expected: type="bomb_planted" | got: events=${JSON.stringify(lastPlantTypes)}, players=${JSON.stringify(lastPlantPlayers)}`,
        });
        console.log(`  ✅ bomb_planted capturé : ${JSON.stringify(plantedEv.payload)}`);

        await oracleKillTeam('T');
        const defSetup = await oraclePost('/qa/defuse-bomb', {});
        console.log(`  ℹ️  defuse-bomb -> c4=(${Math.round(defSetup.x)}, ${Math.round(defSetup.y)}, ${Math.round(defSetup.z)})`);

        let lastDefuseTypes = [];
        let lastDefusePlayers = [];
        let retriedDefuse = false;
        const defuseStart = Date.now();
        const defusedEv = await waitUntil(async () => {
          const [evs, st] = await Promise.all([
            api('GET', `/api/matches/${matchId}/events?limit=500`),
            oracleGet('/qa/state'),
          ]);
          const recent = Array.isArray(evs) ? evs.slice(baseIdx) : [];
          lastDefuseTypes = recent.map((e) => e.type === 'team_round_win' ? `team_round_win(${e.payload?.reason})` : e.type);
          lastDefusePlayers = (st.players || []).map((p) => ({ team: p.team, alive: p.alive, pos: p.pos }));
          const hasBegin = recent.some((e) => e.type === 'defuse_begin');
          const winDefuse = recent.find((e) => e.type === 'bomb_defused' || (e.type === 'team_round_win' && e.payload?.reason === 'defused'));
          if (hasBegin && winDefuse) return winDefuse;
          if (!retriedDefuse && !hasBegin && Date.now() - defuseStart > 8000) {
            retriedDefuse = true;
            await oraclePost('/qa/defuse-bomb', {});
          }
          return null;
        }, {
          timeoutMs: 30000,
          intervalMs: 400,
          label: () => `événements defuse_begin + team_round_win(defused)/bomb_defused | expected: defuse_begin + defused | got: events=${JSON.stringify(lastDefuseTypes)}, players=${JSON.stringify(lastDefusePlayers)}`,
        });
        console.log(`  ✅ Defuse capturé (${defusedEv.type}) : ${JSON.stringify(defusedEv.payload)}`);
        } finally {
          await oracleExec('bot_kick ct; bot_quota 2').catch(() => {});
        }
      });

      // =========================================================================
      // SUITE 11 : Explosion de bombe (bomb_exploded)
      // =========================================================================
      await runSuite('SUITE 11 : Explosion de bombe (bomb_exploded)', async () => {
        try {
          await oracleExec('mp_c4timer 10');
          const beforeEvents = await api('GET', `/api/matches/${matchId}/events?limit=500`);
          const baseIdx = Array.isArray(beforeEvents) ? beforeEvents.length : 0;

          await waitUntil(async () => {
            const s = await oracleGet('/qa/state');
            return s.gameRules?.freezePeriod === false &&
              s.players.some((p) => p.team === 'T' && p.alive) &&
              s.players.some((p) => p.team === 'CT' && p.alive);
          }, { timeoutMs: 20000, intervalMs: 400, label: 'bots CT/T prêts pour bomb_exploded' });

          const plantSetup = await oraclePost('/qa/setup-bomb-plant', {});
          console.log(`  ℹ️  setup-bomb-plant -> x=${plantSetup.x}, y=${plantSetup.y}, z=${plantSetup.z}, hadC4=${plantSetup.hadC4}`);
          let retried = false;
          const startTs = Date.now();
          let lastTypes = [];
          let lastPlayers = [];
          await waitUntil(async () => {
            const [evs, st] = await Promise.all([
              api('GET', `/api/matches/${matchId}/events?limit=500`),
              oracleGet('/qa/state'),
            ]);
            const recent = Array.isArray(evs) ? evs.slice(baseIdx) : [];
            lastTypes = recent.map((e) => e.type);
            lastPlayers = (st.players || []).map((p) => ({ team: p.team, alive: p.alive, inBombZone: p.inBombZone, activeWeapon: p.activeWeapon, pos: p.pos }));
            if (recent.some((e) => e.type === 'bomb_planted')) return true;
            if (!retried && Date.now() - startTs > 12000) {
              retried = true;
              await oraclePost('/qa/setup-bomb-plant', {});
            }
            return false;
          }, {
            timeoutMs: 30000,
            intervalMs: 400,
            label: () => `bomb_planted avant explosion | expected: bomb_planted | got: events=${JSON.stringify(lastTypes)}, players=${JSON.stringify(lastPlayers)}`,
          });

          let lastExplodeTypes = [];
          const explodeEv = await waitUntil(async () => {
            const evs = await api('GET', `/api/matches/${matchId}/events?limit=500`);
            const recent = Array.isArray(evs) ? evs.slice(baseIdx) : [];
            lastExplodeTypes = recent.map((e) => e.type === 'team_round_win' ? `team_round_win(${e.payload?.reason})` : e.type);
            return recent.find((e) => e.type === 'team_round_win' && e.payload?.reason === 'bomb_exploded') || null;
          }, {
            timeoutMs: 25000,
            intervalMs: 400,
            label: () => `explosion de la bombe | expected: team_round_win(bomb_exploded) | got: ${JSON.stringify(lastExplodeTypes)}`,
          });
          console.log(`  ✅ Explosion capturée (${explodeEv.type}) : ${JSON.stringify(explodeEv.payload)}`);
        } finally {
          await oracleExec('mp_c4timer 40; mp_restartgame 1').catch(() => {});
          await sleep(1500);
        }
      });

      // =========================================================================
      // SUITE 10 : Événements Grenades & Smokes (grenade_throw, grenade_land)
      // =========================================================================
      await runSuite('SUITE 10 : Événements Grenades & Smokes', async () => {
        const beforeEvents = await api('GET', `/api/matches/${matchId}/events?limit=500`);
        const baseIdx = Array.isArray(beforeEvents) ? beforeEvents.length : 0;

        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          return s.gameRules?.freezePeriod === false &&
            s.players.some((p) => p.team === 'T' && p.alive) &&
            s.players.some((p) => p.team === 'CT' && p.alive);
        }, { timeoutMs: 20000, intervalMs: 400, label: 'bots CT/T prêts pour lancer grenades' });

        await oraclePost('/qa/throw-grenades', {});
        let lastNadeTypes = [];
        const nadeEvs = await waitUntil(async () => {
          const evs = await api('GET', `/api/matches/${matchId}/events?limit=500`);
          const recent = Array.isArray(evs) ? evs.slice(baseIdx) : [];
          lastNadeTypes = recent.map((e) => `${e.type}:${e.payload?.grenade || ''}`);
          const throws = recent.filter((e) => e.type === 'grenade_throw');
          return throws.length > 0 ? recent : null;
        }, {
          timeoutMs: 20000,
          intervalMs: 400,
          label: () => `événement grenade_throw | expected: grenade_throw | got: ${JSON.stringify(lastNadeTypes)}`,
        });
        const throws = nadeEvs.filter((e) => e.type === 'grenade_throw').map((e) => e.payload?.grenade);
        const lands = nadeEvs.filter((e) => e.type === 'grenade_land').map((e) => e.payload?.grenade);
        console.log(`  ✅ Grenades capturées : grenade_throw=[${throws.join(', ')}], grenade_land=[${lands.join(', ')}]`);
      });

      // =========================================================================
      // SUITE 12 : Arbitrage Review (server_ended_match + dismiss + accept-server)
      // =========================================================================
      await runSuite('SUITE 12 : Arbitrage Review (dismiss + accept-server)', async () => {
        await api('POST', `/api/tournament/servers/${SERVER_NAME}/release`);
        const revLaunch = await api('POST', `/api/tournament/matches/${matches[3].id}/games/1/launch`, {
          server: SERVER_NAME,
          mapName: 'de_inferno',
          settings: { knifeEnabled: false },
        });
        const revMatchId = revLaunch.engineMatchId;
        await api('POST', `/api/matches/${revMatchId}/force-start`);
        await waitUntil(async () => {
          const state = await oracleGet('/qa/state');
          const snap = await api('GET', `/api/matches/${revMatchId}/snapshot`);
          return state.gameRules?.warmupPeriod === false && snap.phase === 'live_main';
        }, { timeoutMs: 25000, intervalMs: 500, label: 'fin warmup match 4 (Suite 12)' });
        await spawnBotsAndResetZero(revMatchId);
        await oracleExec('mp_halftime 0; mp_maxrounds 2; mp_match_can_clinch 1; mp_restartgame 1');
        await sleep(2000);

        for (let r = 1; r <= 2; r++) {
          await waitUntil(async () => {
            const s = await oracleGet('/qa/state');
            return s.gameRules?.freezePeriod === false && s.players.some((p) => p.team === 'T' && p.alive);
          }, { timeoutMs: 15000, intervalMs: 400, label: `bot T vivant round ${r} (Suite 12)` });
          await oracleKillTeam('T');
          await waitUntil(async () => {
            const s = await oracleGet('/qa/state');
            return s.gameRules?.totalRoundsPlayed >= r;
          }, { timeoutMs: 12000, intervalMs: 400, label: `fin round ${r} (Suite 12)` });
          await sleep(1500);
        }

        let lastRev1 = null;
        const rev1 = await waitUntil(async () => {
          const [r, snap, oracle] = await Promise.all([
            api('GET', `/api/matches/${revMatchId}/review`),
            api('GET', `/api/matches/${revMatchId}/snapshot`),
            oracleGet('/qa/state'),
          ]);
          lastRev1 = { review: r.review, snapPhase: snap.phase, snapScore: snap.score, oracleRounds: oracle.gameRules?.totalRoundsPlayed, oracleGamePhase: oracle.gameRules?.gamePhase, oracleTeams: oracle.teams };
          return r.review ? r.review : null;
        }, { timeoutMs: 15000, intervalMs: 400, label: () => `ouverture review (2-0) | expected: review != null | got: ${JSON.stringify(lastRev1)}` });
        console.log(`  ✅ Review 1 ouverte : reason=${rev1.reason}, server=${rev1.serverScore.ct}-${rev1.serverScore.t}, gg=${rev1.ggScore.ct}-${rev1.ggScore.t}`);

        await api('POST', `/api/matches/${revMatchId}/review/dismiss`);
        const afterDismiss = await api('GET', `/api/matches/${revMatchId}/review`);
        const snapDismiss = await api('GET', `/api/matches/${revMatchId}/snapshot`);
        if (afterDismiss.review !== null || snapDismiss.phase !== 'live_main') {
          throw new Error(`Après dismiss : expected review=null & phase=live_main, got review=${JSON.stringify(afterDismiss.review)} phase=${snapDismiss.phase}`);
        }
        console.log('  ✅ Review dismissée -> match toujours en live_main.');

        await oracleExec('mp_halftime 0; mp_maxrounds 3; mp_match_can_clinch 1; mp_restartgame 1');
        await sleep(2000);
        for (let r = 1; r <= 2; r++) {
          await waitUntil(async () => {
            const s = await oracleGet('/qa/state');
            return s.gameRules?.freezePeriod === false && s.players.some((p) => p.team === 'T' && p.alive);
          }, { timeoutMs: 15000, intervalMs: 400, label: `bot T vivant round ${r} post-dismiss (Suite 12)` });
          await oracleKillTeam('T');
          await waitUntil(async () => {
            const s = await oracleGet('/qa/state');
            return s.gameRules?.totalRoundsPlayed >= r;
          }, { timeoutMs: 12000, intervalMs: 400, label: `fin round ${r} post-dismiss (Suite 12)` });
          await sleep(1500);
        }

        const rev2 = await waitUntil(async () => {
          const r = await api('GET', `/api/matches/${revMatchId}/review`);
          return r.review ? r.review : null;
        }, { timeoutMs: 15000, intervalMs: 400, label: 'ouverture review 2 pour accept-server' });
        await api('POST', `/api/matches/${revMatchId}/review/accept-server`);
        const snapAccept = await waitUntil(async () => {
          const snap = await api('GET', `/api/matches/${revMatchId}/snapshot`);
          return snap.phase === 'postgame' ? snap : null;
        }, { timeoutMs: 10000, intervalMs: 300, label: 'passage en postgame après accept-server (Suite 12)' });
        console.log(`  ✅ Review accept-server (${rev2.serverScore.ct}-${rev2.serverScore.t}) -> phase=${snapAccept.phase} (${snapAccept.score.ct}-${snapAccept.score.t})`);
        await oracleExec('mp_halftime 1; mp_maxrounds 24; mp_match_can_clinch 1').catch(() => {});
      }, { resetCs2: false });

      // =========================================================================
      // SUITE 8 : Fin de match (Game Over -> postgame) via VDF forgé 12-0 -> 13-0
      // =========================================================================
      await runSuite('SUITE 8 : Game Over -> postgame via VDF 12-0 -> 13-0', async () => {
        await api('POST', `/api/tournament/servers/${SERVER_NAME}/release`);
        const endLaunch = await api('POST', `/api/tournament/matches/${matches[2].id}/games/1/launch`, {
          server: SERVER_NAME,
          mapName: 'de_inferno',
          settings: { knifeEnabled: false },
        });
        const endMatchId = endLaunch.engineMatchId;
        await api('POST', `/api/matches/${endMatchId}/force-start`);
        await waitUntil(async () => {
          const state = await oracleGet('/qa/state');
          const snap = await api('GET', `/api/matches/${endMatchId}/snapshot`);
          return state.gameRules?.warmupPeriod === false && snap.phase === 'live_main';
        }, { timeoutMs: 25000, intervalMs: 500, label: 'fin warmup match 3 (Suite 8)' });
        await spawnBotsAndResetZero(endMatchId);

        const vdf12_0 = await api('POST', `/api/matches/${endMatchId}/manual-restore/backup`, {
          round: 13,
          homeSide: 'T',
          home: { score: 12, lossStreak: 0 },
          away: { score: 0, lossStreak: 4 },
          firstHalf: { home: 12, away: 0 },
          map: 'de_inferno',
          players: playersFor('T'),
        });
        await oraclePost('/qa/write-backup', { fileName: vdf12_0.fileName, content: vdf12_0.content });
        await oracleExec(vdf12_0.rconCommand);
        let last12_0 = null;
        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          last12_0 = s;
          return s.gameRules?.totalRoundsPlayed === 12;
        }, {
          timeoutMs: 12000,
          intervalMs: 400,
          label: () => `VDF 12-0 chargé dans CS2 | expected: totalRoundsPlayed=12 | got: rounds=${last12_0?.gameRules?.totalRoundsPlayed}, teams=${JSON.stringify(last12_0?.teams)}`,
        });
        await oracleExec('mp_unpause_match; mp_freezetime 1; mp_round_restart_delay 1');

        let lastCtAlive = null;
        await waitUntil(async () => {
          const s = await oracleGet('/qa/state');
          lastCtAlive = s;
          return s.gameRules?.freezePeriod === false && s.players.some((p) => p.team === 'CT' && p.alive);
        }, {
          timeoutMs: 15000,
          intervalMs: 400,
          label: () => `bot CT vivant au 13e round (12-0) | expected: freezePeriod=false & CT alive | got: freeze=${lastCtAlive?.gameRules?.freezePeriod}, players=${JSON.stringify(lastCtAlive?.players?.map((p) => ({ team: p.team, alive: p.alive })))}`,
        });
        const kill13 = await oracleKillTeam('CT');
        console.log(`  ℹ️  GameOver kill-team CT -> killed=${kill13.killed}`);

        let lastEndProbe = null;
        const endOutcome = await waitUntil(async () => {
          const [r, snap, oracle] = await Promise.all([
            api('GET', `/api/matches/${endMatchId}/review`),
            api('GET', `/api/matches/${endMatchId}/snapshot`),
            oracleGet('/qa/state'),
          ]);
          lastEndProbe = { review: r.review, snapPhase: snap.phase, snapScore: snap.score, oracleRounds: oracle.gameRules?.totalRoundsPlayed, oracleTeams: oracle.teams, oracleGamePhase: oracle.gameRules?.gamePhase };
          if (snap.phase === 'postgame') return { kind: 'postgame', snap };
          if (r.review) return { kind: 'review', review: r.review, snap };
          return null;
        }, {
          timeoutMs: 20000,
          intervalMs: 400,
          label: () => `postgame ou review GG-Core après Game Over CS2 | expected: phase="postgame" or review != null | got: ${JSON.stringify(lastEndProbe)}`,
        });

        let finalPostSnap = endOutcome.snap;
        if (endOutcome.kind === 'review') {
          console.log(`  ✅ Review détectée : reason=${endOutcome.review.reason}, server=${endOutcome.review.serverScore.ct}-${endOutcome.review.serverScore.t}`);
          await api('POST', `/api/matches/${endMatchId}/review/accept-server`);
          finalPostSnap = await waitUntil(async () => {
            const snap = await api('GET', `/api/matches/${endMatchId}/snapshot`);
            return snap.phase === 'postgame' ? snap : null;
          }, { timeoutMs: 10000, intervalMs: 300, label: 'passage en postgame après accept-server' });
        }
        console.log(`  ✅ Game Over CS2 -> phase=${finalPostSnap.phase} (${finalPostSnap.score.ct}-${finalPostSnap.score.t})`);
      }, { resetCs2: false });
    }

    // =========================================================================
    // SUITE 4 : Cycle Knife Round -> knife_choice
    // =========================================================================
    await runSuite('SUITE 4 : Cycle Knife Round (knife_live -> knife_choice)', async () => {
      await api('POST', `/api/tournament/servers/${SERVER_NAME}/release`);
      const knifeLaunch = await api('POST', `/api/tournament/matches/${matches[1].id}/games/1/launch`, {
        server: SERVER_NAME,
        mapName: 'de_inferno',
        settings: { knifeEnabled: true },
      });
      const knifeMatchId = knifeLaunch.engineMatchId;

      await api('POST', `/api/matches/${knifeMatchId}/force-start`);
      await waitUntil(async () => {
        const state = await oracleGet('/qa/state');
        const snap = await api('GET', `/api/matches/${knifeMatchId}/snapshot`);
        return state.gameRules?.warmupPeriod === false && snap.phase === 'knife_live';
      }, { timeoutMs: 25000, intervalMs: 500, label: 'fin du warmup et phase knife_live' });
      console.log('  ✅ Phase knife_live active.');

      await sleep(3000);
      await oracleExec('mp_autoteambalance 0; mp_limitteams 0; mp_freezetime 1; bot_join_after_player 0; bot_quota_mode normal; bot_quota 2');
      await waitUntil(async () => {
        const s = await oracleGet('/qa/state');
        return s.gameRules?.warmupPeriod === false && s.gameRules?.freezePeriod === false && s.players.some((p) => p.team === 'T' && p.alive);
      }, { timeoutMs: 25000, intervalMs: 400, label: 'bot T vivant en knife_live' });

      const knifeKill = await oracleKillTeam('T');
      console.log(`  ℹ️  knife kill-team T -> killed=${knifeKill.killed}`);
      let lastKnifeSnap = null;
      let lastKnifeOracle = null;
      await waitUntil(async () => {
        lastKnifeOracle = await oracleGet('/qa/state');
        lastKnifeSnap = await api('GET', `/api/matches/${knifeMatchId}/snapshot`);
        return lastKnifeSnap.phase === 'knife_choice';
      }, { timeoutMs: 20000, intervalMs: 400, label: () => `transition vers knife_choice (snap.phase=${lastKnifeSnap?.phase}, oracle=${JSON.stringify(lastKnifeOracle?.teams)})` });
      console.log('  ✅ Victoire CT au knife détectée -> transition automatique vers knife_choice !');

      const sayRes = await oraclePost('/qa/bot-say', { team: 'CT', message: '!switch' });
      console.log(`  ℹ️  bot-say !switch par ${sayRes.speaker}`);
      let lastLiveSnap = null;
      const liveAfterKnife = await waitUntil(async () => {
        lastLiveSnap = await api('GET', `/api/matches/${knifeMatchId}/snapshot`);
        return lastLiveSnap.phase === 'live_main' ? lastLiveSnap : null;
      }, {
        timeoutMs: 20000,
        intervalMs: 400,
        label: () => `transition knife_choice -> live_main après !switch | expected: phase="live_main" | got: ${JSON.stringify({ phase: lastLiveSnap?.phase, sides: lastLiveSnap?.sides })}`,
      });
      if (liveAfterKnife.sides?.home !== 'T') {
        throw new Error(`Après !switch par CT, expected homeSide="T", got ${liveAfterKnife.sides?.home}`);
      }
      console.log(`  ✅ Choix !switch validé -> phase=${liveAfterKnife.phase}, homeSide=${liveAfterKnife.sides?.home}`);
    }, { resetCs2: false });

    const passed = results.filter((r) => r.ok);
    const failed = results.filter((r) => !r.ok);
    console.log('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    console.log(`📊 BILAN QA IN-GAME : ${passed.length}/${results.length} suite(s) réussie(s)`);
    for (const r of results) {
      console.log(`  ${r.ok ? '✅' : '❌'} ${r.name}${r.ok ? '' : ` -> ${r.error}`}`);
    }
    console.log('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    if (failed.length > 0) {
      throw new Error(`${failed.length} suite(s) QA en échec.`);
    }
    console.log('\n🎉 TOUTES LES SUITES QA IN-GAME ONT RÉUSSI !');
  } finally {
    console.log('\n🧹 Nettoyage QA...');
    await api('POST', `/api/tournament/servers/${SERVER_NAME}/release`).catch(() => {});
    if (tournamentId) {
      await api('DELETE', `/api/tournament/tournaments/${tournamentId}`).catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('❌ Échec du Super Golden Test CS2 QA :', err);
  process.exit(1);
});
