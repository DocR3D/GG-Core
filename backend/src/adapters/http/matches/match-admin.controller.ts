// src/adapters/http/matches/match-admin.controller.ts
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { ApiBadRequestResponse, ApiOkResponse, ApiOperation, ApiParam } from '@nestjs/swagger';
import type { Session } from '@app/auth/auth.service';
import { MatchAdminError, MatchAdminService } from '@app/match/admin/match-admin.service';
import { RestoreBackupService, RestoreStateError } from '@app/match/restore/restore-backup.service';
import { RestoreDraftService, type RestoreDraft } from '@app/match/restore/restore-draft.service';
import { AdminOnly } from '../docs/admin-only.decorator';
import { RestoreBackupDto, RestoreStateDto } from './dto/restore-state.dto';
import { authorOf } from '../tournament/tournament-matches.controller';

type AdminRequest = Request & { ggSession?: Session | null };

/**
 * Match console (admins): commands on a match of the real-time engine (for a tournament game, its game id) and its
 * event log. Every POST here is admin-only like any change (auth middleware); the author comes from the session.
 */
@Controller('matches/:id')
export class MatchAdminController {
  constructor(
    private readonly admin: MatchAdminService,
    private readonly restoreBackups: RestoreBackupService,
    private readonly restoreDrafts: RestoreDraftService,
  ) {}

  /** Technical pause, until Reprendre. */
  @Post('pause')
  @HttpCode(200)
  pause(@Param('id') matchId: string, @Req() req: AdminRequest) {
    return this.run(() => this.admin.pauseMatch(matchId, authorOf(req.ggSession)));
  }

  /** Resume (any pause, or the server's own pause after a backup restore). */
  @Post('unpause')
  @HttpCode(200)
  unpause(@Param('id') matchId: string, @Req() req: AdminRequest) {
    return this.run(() => this.admin.unpauseMatch(matchId, authorOf(req.ggSession)));
  }

  /** Start without waiting for !ready (warmup, knife warmup, halftime warmup). */
  @Post('force-start')
  @HttpCode(200)
  forceStart(@Param('id') matchId: string, @Req() req: AdminRequest) {
    return this.run(() => this.admin.forceStart(matchId, authorOf(req.ggSession)));
  }

  /** Before the live, back to the warmup or the knife: { phase: "warmup" | "knife" }. */
  @Post('phase')
  @HttpCode(200)
  setPhase(@Param('id') matchId: string, @Body() body: { phase?: string }, @Req() req: AdminRequest) {
    return this.run(() => this.admin.setPhase(matchId, String(body?.phase ?? ''), authorOf(req.ggSession)));
  }

  /** Before the live: the two teams change side, GG-Core follows them. */
  @Post('swap-teams')
  @HttpCode(200)
  swapTeams(@Param('id') matchId: string, @Req() req: AdminRequest) {
    return this.run(() => this.admin.swapTeams(matchId, authorOf(req.ggSession)));
  }

  /** Replay a round from the backup CS2 wrote at its start: { round } (1 = first round). */
  @Post('restore')
  @HttpCode(200)
  restore(@Param('id') matchId: string, @Body() body: { round: number }, @Req() req: AdminRequest) {
    return this.run(() => this.admin.restoreRound(matchId, Number(body?.round), authorOf(req.ggSession)));
  }

  /**
   * What GG-Core remembers of a round, as the state the restore takes: the score round by round, the loss streaks, the money
   * of each player at the start of the round, the players of the match. The admin gives the round (`round`) or the score the
   * game goes back to (`scoreHome` and `scoreAway`), corrects what is wrong, and sends it to restore-backup. What nobody
   * records (what each player carries) is flagged in `missing`. Admins only: it holds the SteamIDs and the money.
   */
  @Get('manual-restore/draft')
  @Header('Cache-Control', 'private, no-store')
  @AdminOnly()
  @ApiOperation({ description: 'Admin only. Returns what GG-Core remembers of a round (uncached) so the admin can review/correct it before posting to manual-restore/backup.' })
  @ApiParam({ name: 'id', description: 'Id of the match', example: '5f2b8c1e-3d4a-4e7b-9c10-2a6f8d3b7e45' })
  @ApiOkResponse({ description: 'Round state draft from GG-Core memory, with sources, missing fields and next step' })
  restoreDraft(
    @Param('id') matchId: string,
    @Query('round') round: string | undefined,
    @Query('scoreHome') scoreHome: string | undefined,
    @Query('scoreAway') scoreAway: string | undefined,
    @Req() req: AdminRequest,
  ): Promise<RestoreDraft> {
    if (req.ggSession?.role !== 'admin') throw new ForbiddenException('admins only');
    const num = (v: string | undefined) => (v === undefined || v === '' ? undefined : Number(v));
    return this.run(() => this.restoreDrafts.draft(matchId, { round: num(round), scoreHome: num(scoreHome), scoreAway: num(scoreAway) }));
  }

  /**
   * Builds the CS2 round backup of a state asked for (round, score, loss streaks, money and what each player carries),
   * for when the server has no backup of the round. Sends nothing to the server: the file is given back, to be put in the
   * game folder and loaded with the command that comes with it.
   *
   * Step of the manual restore, which goes: GET manual-restore/draft (what GG-Core knows, a starting point that is optional:
   * a state typed by hand is accepted as well), the admin corrects, then this route, then the file is put on the server
   * and loaded.
   */
  @Post('manual-restore/backup')
  @HttpCode(200)
  @AdminOnly()
  @ApiOperation({ description: 'Admin only. Validates the requested round state against CS2 rules and returns the forged VDF backup file and RCON load command.' })
  @ApiParam({ name: 'id', description: 'Id of the match', example: '5f2b8c1e-3d4a-4e7b-9c10-2a6f8d3b7e45' })
  @ApiOkResponse({ description: 'Forged CS2 round backup file and RCON load command', type: RestoreBackupDto })
  @ApiBadRequestResponse({ description: 'Invalid restore state (CS2 rules or schema violation)' })
  restoreBackup(@Param('id') matchId: string, @Body() body: RestoreStateDto): Promise<RestoreBackupDto> {
    return this.run(() => this.restoreBackups.build(matchId, body));
  }

  /** Message in the game chat: { message }. */
  @Post('say')
  @HttpCode(200)
  say(@Param('id') matchId: string, @Body() body: { message: string }, @Req() req: AdminRequest) {
    return this.run(() => this.admin.say(matchId, body?.message, authorOf(req.ggSession)));
  }

  /** Event log of the match (admins: it holds the chat, the raw logs and the admin actions), oldest first. */
  @Get('events')
  events(@Param('id') matchId: string, @Query('limit') limit: string | undefined, @Req() req: AdminRequest) {
    if (req.ggSession?.role !== 'admin') throw new ForbiddenException('admins only');
    return this.admin.events(matchId, Number(limit) || 200);
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof RestoreStateError) {
        throw new BadRequestException({ statusCode: 400, error: 'Bad Request', message: e.errors, warnings: e.warnings });
      }
      if (!(e instanceof MatchAdminError)) throw e;
      if (e.code === 'not_found') throw new NotFoundException(e.message);
      if (e.code === 'conflict') throw new ConflictException(e.message);
      throw new BadRequestException(e.message);
    }
  }
}
