using System.Net;
using System.Text;
using System.Text.Json;
using CounterStrikeSharp.API;
using CounterStrikeSharp.API.Core;
using CounterStrikeSharp.API.Modules.Utils;

namespace GGCore.QaOracle;

/// <summary>
/// Plugin QA strictement réservé à l'environnement de dev / CI (profil cs2-qa).
/// Expose l'état mémoire réel du serveur CS2 en HTTP (:27080) pour comparer avec GG-Core.
/// </summary>
public class QaOraclePlugin : BasePlugin
{
    public override string ModuleName => "GGCore.QaOracle";
    public override string ModuleVersion => "1.0.0";
    public override string ModuleAuthor => "GG-Core";
    public override string ModuleDescription => "HTTP QA Oracle for automated CS2 Golden Tests";

    private HttpListener? _listener;
    private CancellationTokenSource? _cts;
    private Task? _listenTask;
    private bool _freezeCt;
    private readonly Dictionary<int, Vector> _frozenCts = new();

    public override void Load(bool hotReload)
    {
        RegisterListener<Listeners.OnTick>(OnTick);
        _cts = new CancellationTokenSource();
        _listener = new HttpListener();
        _listener.Prefixes.Add("http://+:27080/");
        _listener.Start();

        _listenTask = Task.Run(() => ListenLoopAsync(_cts.Token));
        Console.WriteLine("[GGCore.QaOracle] HTTP QA Oracle listening on :27080");
    }

    private void OnTick()
    {
        if (!_freezeCt || _frozenCts.Count == 0) return;
        foreach (var ct in Utilities.GetPlayers())
        {
            if (ct.IsValid && !ct.IsHLTV && ct.PawnIsAlive && ct.TeamNum == (int)CsTeam.CounterTerrorist)
            {
                if (_frozenCts.TryGetValue(ct.Slot, out var pos))
                {
                    ct.PlayerPawn.Value?.Teleport(pos, null, Vector.Zero);
                }
            }
        }
    }

    public override void Unload(bool hotReload)
    {
        try
        {
            _cts?.Cancel();
            _listener?.Stop();
            _listener?.Close();
        }
        catch
        {
            // Ignore shutdown errors
        }
        Console.WriteLine("[GGCore.QaOracle] Stopped.");
    }

    private async Task ListenLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested && _listener != null && _listener.IsListening)
        {
            HttpListenerContext ctx;
            try
            {
                ctx = await _listener.GetContextAsync();
            }
            catch (HttpListenerException) when (ct.IsCancellationRequested)
            {
                break;
            }
            catch (ObjectDisposedException)
            {
                break;
            }
            catch (Exception ex)
            {
                Console.WriteLine($"[GGCore.QaOracle] Listener error: {ex.Message}");
                continue;
            }

            _ = Task.Run(() => HandleRequestAsync(ctx), ct);
        }
    }

    private async Task HandleRequestAsync(HttpListenerContext ctx)
    {
        var path = ctx.Request.Url?.AbsolutePath ?? "/";
        var method = ctx.Request.HttpMethod.ToUpperInvariant();

        try
        {
            if (method == "GET" && path == "/qa/health")
            {
                var json = await RunOnMainThreadAsync(() => JsonSerializer.Serialize(new
                {
                    ok = true,
                    plugin = ModuleName,
                    version = ModuleVersion,
                    map = Server.MapName
                }));
                await WriteJsonAsync(ctx.Response, 200, json);
                return;
            }

            if (method == "GET" && path == "/qa/state")
            {
                var json = await RunOnMainThreadAsync(ReadGameStateJson);
                await WriteJsonAsync(ctx.Response, 200, json);
                return;
            }

            if (method == "POST" && path == "/qa/respawn-bots")
            {
                var count = await RunOnMainThreadAsync(() =>
                {
                    int respawned = 0;
                    foreach (var p in Utilities.GetPlayers())
                    {
                        if (p.IsValid && !p.IsHLTV && p.IsBot && !p.PawnIsAlive)
                        {
                            p.Respawn();
                            respawned++;
                        }
                    }
                    return respawned;
                });
                await WriteJsonAsync(ctx.Response, 200, JsonSerializer.Serialize(new { ok = true, respawned = count }));
                return;
            }

            if (method == "POST" && path == "/qa/duel")
            {
                var result = await RunOnMainThreadAsync(() =>
                {
                    var players = Utilities.GetPlayers().Where(p => p.IsValid && !p.IsHLTV && p.PawnIsAlive).ToList();
                    var ct = players.FirstOrDefault(p => p.TeamNum == (int)CsTeam.CounterTerrorist);
                    var t = players.FirstOrDefault(p => p.TeamNum == (int)CsTeam.Terrorist);
                    if (ct?.PlayerPawn.Value == null || t?.PlayerPawn.Value == null)
                    {
                        return new { ok = false, error = "missing alive CT or T bot" };
                    }

                    var ctPos = ct.PlayerPawn.Value.AbsOrigin;
                    if (ctPos == null) return new { ok = false, error = "missing ct AbsOrigin" };

                    var targetPos = new Vector(ctPos.X + 120f, ctPos.Y, ctPos.Z + 4f);
                    t.PlayerPawn.Value.Teleport(targetPos, new QAngle(0, 180, 0), Vector.Zero);
                    ct.PlayerPawn.Value.Teleport(ctPos, new QAngle(0, 0, 0), Vector.Zero);

                    t.PlayerPawn.Value.Health = 20;
                    Utilities.SetStateChanged(t.PlayerPawn.Value, "CBaseEntity", "m_iHealth");

                    ct.GiveNamedItem("weapon_m4a1");
                    t.GiveNamedItem("weapon_ak47");
                    Server.ExecuteCommand("bot_dont_shoot 0");

                    return new { ok = true, error = (string?)null };
                });

                await WriteJsonAsync(ctx.Response, result.ok ? 200 : 400, JsonSerializer.Serialize(result));
                return;
            }

            if (method == "POST" && path == "/qa/throw-grenades")
            {
                var result = await RunOnMainThreadAsync(() =>
                {
                    var players = Utilities.GetPlayers().Where(p => p.IsValid && !p.IsHLTV && p.PawnIsAlive).ToList();
                    var ct = players.FirstOrDefault(p => p.TeamNum == (int)CsTeam.CounterTerrorist);
                    var t = players.FirstOrDefault(p => p.TeamNum == (int)CsTeam.Terrorist);
                    if (ct?.PlayerPawn.Value == null || t?.PlayerPawn.Value == null)
                    {
                        return new { ok = false, error = "missing alive CT or T bot" };
                    }

                    var ctPos = ct.PlayerPawn.Value.AbsOrigin;
                    if (ctPos == null) return new { ok = false, error = "missing ct AbsOrigin" };

                    foreach (var p in new[] { ct, t })
                    {
                        p.RemoveWeapons();
                        p.GiveNamedItem("weapon_knife");
                        p.GiveNamedItem("weapon_smokegrenade");
                        p.GiveNamedItem("weapon_flashbang");
                        p.GiveNamedItem("weapon_hegrenade");
                    }

                    t.PlayerPawn.Value.Teleport(new Vector(ctPos.X + 200f, ctPos.Y, ctPos.Z + 4f), new QAngle(0, 180, 0), Vector.Zero);
                    ct.PlayerPawn.Value.Teleport(ctPos, new QAngle(0, 0, 0), Vector.Zero);
                    Server.ExecuteCommand("bot_knives_only 0; bot_allow_grenades 1; bot_dont_shoot 0; bot_stop 0");

                    return new { ok = true, error = (string?)null };
                });

                await WriteJsonAsync(ctx.Response, result.ok ? 200 : 400, JsonSerializer.Serialize(result));
                return;
            }

            if (method == "POST" && path == "/qa/setup-bomb-plant")
            {
                var result = await RunOnMainThreadAsync(() =>
                {
                    var ts = Utilities.GetPlayers()
                        .Where(p => p.IsValid && !p.IsHLTV && p.PawnIsAlive && p.TeamNum == (int)CsTeam.Terrorist && p.PlayerPawn.Value != null)
                        .ToList();
                    if (ts.Count == 0) return new { ok = false, error = (string?)"missing alive T bot", x = 0f, y = 0f, z = 0f, inBombZone = false, hadC4 = false };

                    var target = Utilities.FindAllEntitiesByDesignerName<CBaseEntity>("func_bomb_target").FirstOrDefault();
                    if (target == null) return new { ok = false, error = (string?)"no func_bomb_target on map", x = 0f, y = 0f, z = 0f, inBombZone = false, hadC4 = false };

                    var origin = target.AbsOrigin ?? Vector.Zero;
                    var mins = target.Collision?.Mins ?? Vector.Zero;
                    var maxs = target.Collision?.Maxs ?? Vector.Zero;
                    var cx = origin.X + (mins.X + maxs.X) * 0.5f;
                    var cy = origin.Y + (mins.Y + maxs.Y) * 0.5f;
                    var cz = origin.Z + mins.Z + 12f;
                    if (Server.MapName == "de_inferno" || (Math.Abs(cx) < 1f && Math.Abs(cy) < 1f))
                    {
                        // Sol ouvert du site A sur de_inferno (le centre exact du trigger tombe dans la caisse centrale)
                        cx = 2070f; cy = 430f; cz = 168f;
                    }

                    _frozenCts.Clear();
                    foreach (var ct in Utilities.GetPlayers().Where(p => p.IsValid && !p.IsHLTV && p.PawnIsAlive && p.TeamNum == (int)CsTeam.CounterTerrorist))
                    {
                        if (ct.PlayerPawn.Value != null)
                        {
                            ct.RemoveWeapons();
                            var p = ct.PlayerPawn.Value.AbsOrigin;
                            if (p != null) _frozenCts[ct.Slot] = new Vector(p.X, p.Y, p.Z);
                        }
                    }
                    _freezeCt = _frozenCts.Count > 0;

                    var plantOffsets = new (float dx, float dy)[] { (0f, 0f), (-30f, -20f), (0f, 30f), (-30f, 20f) };
                    bool anyHadC4 = false;
                    for (int i = 0; i < ts.Count; i++)
                    {
                        var t = ts[i];
                        var off = plantOffsets[i % plantOffsets.Length];
                        var hadC4 = t.PlayerPawn.Value!.WeaponServices?.MyWeapons
                            .Any(w => w.Value?.DesignerName == "weapon_c4") ?? false;
                        if (hadC4) anyHadC4 = true;
                        t.RemoveWeapons();
                        t.GiveNamedItem("weapon_c4");
                        t.PlayerPawn.Value.Teleport(new Vector(cx + off.dx, cy + off.dy, cz), new QAngle(0, 0, 0), Vector.Zero);
                    }
                    Server.ExecuteCommand("mp_unpause_match; mp_give_player_c4 1; bot_knives_only 0; bot_dont_shoot 0; bot_defer_to_human_goals 0; bot_stop 0");

                    return new { ok = true, error = (string?)null, x = cx, y = cy, z = cz, inBombZone = ts[0].PlayerPawn.Value!.InBombZone, hadC4 = anyHadC4 };
                });

                await WriteJsonAsync(ctx.Response, result.ok ? 200 : 400, JsonSerializer.Serialize(result));
                return;
            }

            if (method == "POST" && path == "/qa/defuse-bomb")
            {
                var result = await RunOnMainThreadAsync(() =>
                {
                    _freezeCt = false;
                    _frozenCts.Clear();
                    var cts = Utilities.GetPlayers()
                        .Where(p => p.IsValid && !p.IsHLTV && p.PawnIsAlive && p.TeamNum == (int)CsTeam.CounterTerrorist && p.PlayerPawn.Value != null)
                        .ToList();
                    if (cts.Count == 0) return new { ok = false, error = (string?)"missing alive CT bot", x = 0f, y = 0f, z = 0f };

                    var c4 = Utilities.FindAllEntitiesByDesignerName<CPlantedC4>("planted_c4").FirstOrDefault();
                    var c4Pos = c4?.AbsOrigin;
                    if (c4Pos == null) return new { ok = false, error = (string?)"no planted_c4 found", x = 0f, y = 0f, z = 0f };

                    var offsets = new (float dx, float dy, float yaw)[]
                    {
                        (48f, 0f, 180f),
                        (-48f, 0f, 0f),
                        (0f, 48f, -90f),
                        (0f, -48f, 90f),
                    };

                    for (int i = 0; i < cts.Count; i++)
                    {
                        var ct = cts[i];
                        var pawn = ct.PlayerPawn.Value!;
                        var off = offsets[i % offsets.Length];
                        ct.GiveNamedItem("weapon_knife");
                        if (pawn.ItemServices != null)
                        {
                            new CCSPlayer_ItemServices(pawn.ItemServices.Handle).HasDefuser = true;
                        }
                        pawn.Teleport(new Vector(c4Pos.X + off.dx, c4Pos.Y + off.dy, c4Pos.Z + 12f), new QAngle(30f, off.yaw, 0f), Vector.Zero);
                    }
                    Server.ExecuteCommand("bot_knives_only 0; bot_dont_shoot 0; bot_defer_to_human_goals 0; bot_stop 0");

                    return new { ok = true, error = (string?)null, x = c4Pos.X, y = c4Pos.Y, z = c4Pos.Z };
                });

                await WriteJsonAsync(ctx.Response, result.ok ? 200 : 400, JsonSerializer.Serialize(result));
                return;
            }

            if (method == "POST" && path == "/qa/write-backup")
            {
                using var reader = new StreamReader(ctx.Request.InputStream, Encoding.UTF8);
                var body = await reader.ReadToEndAsync();
                using var doc = JsonDocument.Parse(body);
                var fileName = doc.RootElement.GetProperty("fileName").GetString() ?? "";
                var content = doc.RootElement.GetProperty("content").GetString() ?? "";

                var safeName = Path.GetFileName(fileName);
                if (string.IsNullOrWhiteSpace(safeName) || safeName != fileName || !safeName.EndsWith(".txt"))
                {
                    await WriteJsonAsync(ctx.Response, 400, "{\"ok\":false,\"error\":\"invalid fileName\"}");
                    return;
                }

                var fullPath = await RunOnMainThreadAsync(() =>
                {
                    var csgoDir = Path.Combine(Server.GameDirectory, "csgo");
                    Directory.CreateDirectory(csgoDir);
                    var target = Path.Combine(csgoDir, safeName);
                    File.WriteAllText(target, content, Encoding.UTF8);
                    return target;
                });

                await WriteJsonAsync(ctx.Response, 200, JsonSerializer.Serialize(new { ok = true, path = fullPath }));
                return;
            }

            if (method == "POST" && path == "/qa/kill-team")
            {
                using var reader = new StreamReader(ctx.Request.InputStream, Encoding.UTF8);
                var body = await reader.ReadToEndAsync();
                using var doc = JsonDocument.Parse(body);
                var teamStr = doc.RootElement.GetProperty("team").GetString()?.ToUpperInvariant();
                var targetTeam = teamStr == "CT" ? CsTeam.CounterTerrorist : CsTeam.Terrorist;

                var killed = await RunOnMainThreadAsync(() =>
                {
                    int count = 0;
                    foreach (var p in Utilities.GetPlayers())
                    {
                        if (p.IsValid && !p.IsHLTV && p.TeamNum == (int)targetTeam && p.PawnIsAlive && p.PlayerPawn.Value != null)
                        {
                            p.PlayerPawn.Value.CommitSuicide(false, true);
                            count++;
                        }
                    }
                    return count;
                });

                await WriteJsonAsync(ctx.Response, 200, JsonSerializer.Serialize(new { ok = true, killed }));
                return;
            }

            if (method == "POST" && path == "/qa/exec")
            {
                using var reader = new StreamReader(ctx.Request.InputStream, Encoding.UTF8);
                var body = await reader.ReadToEndAsync();
                string? command = null;

                if (!string.IsNullOrWhiteSpace(body))
                {
                    if (body.TrimStart().StartsWith("{"))
                    {
                        using var doc = JsonDocument.Parse(body);
                        if (doc.RootElement.TryGetProperty("command", out var cmdProp))
                        {
                            command = cmdProp.GetString();
                        }
                    }
                    else
                    {
                        command = body.Trim();
                    }
                }

                if (string.IsNullOrWhiteSpace(command))
                {
                    await WriteJsonAsync(ctx.Response, 400, "{\"ok\":false,\"error\":\"missing command\"}");
                    return;
                }

                await RunOnMainThreadAsync(() =>
                {
                    if (command.Contains("mp_restartgame", StringComparison.OrdinalIgnoreCase))
                    {
                        _freezeCt = false;
                        _frozenCts.Clear();
                    }
                    Server.ExecuteCommand(command);
                    return "{\"ok\":true}";
                });

                await WriteJsonAsync(ctx.Response, 200, "{\"ok\":true}");
                return;
            }

            if (method == "POST" && path == "/qa/bot-say")
            {
                using var reader = new StreamReader(ctx.Request.InputStream, Encoding.UTF8);
                var body = await reader.ReadToEndAsync();
                using var doc = JsonDocument.Parse(body);
                var teamStr = doc.RootElement.GetProperty("team").GetString()?.ToUpperInvariant() ?? "CT";
                var msg = doc.RootElement.GetProperty("message").GetString() ?? "";
                var targetTeam = teamStr == "CT" ? CsTeam.CounterTerrorist : CsTeam.Terrorist;

                var result = await RunOnMainThreadAsync(() =>
                {
                    var bot = Utilities.GetPlayers().FirstOrDefault(p => p.IsValid && !p.IsHLTV && p.TeamNum == (int)targetTeam);
                    if (bot == null) return new { ok = false, error = (string?)"no bot on team", speaker = "" };
                    bot.ExecuteClientCommandFromServer($"say {msg}");
                    return new { ok = true, error = (string?)null, speaker = bot.PlayerName };
                });

                await WriteJsonAsync(ctx.Response, result.ok ? 200 : 400, JsonSerializer.Serialize(result));
                return;
            }

            await WriteJsonAsync(ctx.Response, 404, "{\"ok\":false,\"error\":\"not found\"}");
        }
        catch (Exception ex)
        {
            var err = JsonSerializer.Serialize(new { ok = false, error = ex.Message });
            await WriteJsonAsync(ctx.Response, 500, err);
        }
    }

    private static Task<T> RunOnMainThreadAsync<T>(Func<T> action)
    {
        var tcs = new TaskCompletionSource<T>(TaskCreationOptions.RunContinuationsAsynchronously);
        Server.NextFrame(() =>
        {
            try
            {
                tcs.SetResult(action());
            }
            catch (Exception ex)
            {
                tcs.SetException(ex);
            }
        });
        return tcs.Task;
    }

    private static string ReadGameStateJson()
    {
        int ctScore = 0;
        int tScore = 0;

        foreach (var team in Utilities.FindAllEntitiesByDesignerName<CCSTeam>("cs_team_manager"))
        {
            if (team.TeamNum == (int)CsTeam.CounterTerrorist)
            {
                ctScore = team.Score;
            }
            else if (team.TeamNum == (int)CsTeam.Terrorist)
            {
                tScore = team.Score;
            }
        }

        var gameRulesProxy = Utilities.FindAllEntitiesByDesignerName<CCSGameRulesProxy>("cs_gamerules").FirstOrDefault();
        var gameRules = gameRulesProxy?.GameRules;

        var players = Utilities.GetPlayers()
            .Where(p => p.IsValid && !p.IsHLTV && p.UserId.HasValue)
            .Select(p =>
            {
                var stats = p.ActionTrackingServices?.MatchStats;
                var pawn = p.PlayerPawn.Value;
                var pos = pawn?.AbsOrigin;
                return new
                {
                    name = p.PlayerName,
                    steamId = p.SteamID.ToString(),
                    userId = p.UserId,
                    isBot = p.IsBot,
                    team = p.TeamNum == (int)CsTeam.CounterTerrorist ? "CT"
                         : p.TeamNum == (int)CsTeam.Terrorist ? "T"
                         : "SPEC",
                    alive = p.PawnIsAlive,
                    inBombZone = pawn?.InBombZone ?? false,
                    activeWeapon = pawn?.WeaponServices?.ActiveWeapon.Value?.DesignerName ?? "",
                    pos = pos == null ? null : new { x = Math.Round(pos.X), y = Math.Round(pos.Y), z = Math.Round(pos.Z) },
                    cash = p.InGameMoneyServices?.Account ?? 0,
                    kills = stats?.Kills ?? 0,
                    deaths = stats?.Deaths ?? 0,
                    assists = stats?.Assists ?? 0,
                    mvps = p.MVPs,
                    damage = stats?.Damage ?? 0
                };
            })
            .ToList();

        return JsonSerializer.Serialize(new
        {
            map = Server.MapName,
            gameRules = gameRules == null ? null : new
            {
                warmupPeriod = gameRules.WarmupPeriod,
                freezePeriod = gameRules.FreezePeriod,
                totalRoundsPlayed = gameRules.TotalRoundsPlayed,
                gamePhase = gameRules.GamePhase
            },
            teams = new
            {
                ct = new { score = ctScore },
                t = new { score = tScore }
            },
            players
        });
    }

    private static async Task WriteJsonAsync(HttpListenerResponse response, int statusCode, string json)
    {
        var bytes = Encoding.UTF8.GetBytes(json);
        response.StatusCode = statusCode;
        response.ContentType = "application/json; charset=utf-8";
        response.ContentLength64 = bytes.Length;
        await response.OutputStream.WriteAsync(bytes);
        response.Close();
    }
}
