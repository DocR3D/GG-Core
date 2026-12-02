import { ApiProperty, ApiSchema } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, Min, ValidateNested } from 'class-validator';
import { CARRIABLE_ITEMS, MAX_LOSS_STREAK, MAX_MONEY, MAX_PLAYERS_PER_TEAM, TEAM_SIDES, type TeamSide } from '@domain/restore/restore-state';

/** What one team has done so far. */
@ApiSchema({ description: 'Score and loss streak of one team before the replayed round' })
export class RestoreTeamStateDto {
  /** Rounds the team has won so far, before the round that is replayed */
  @ApiProperty({ example: 5 })
  @IsInt()
  @Min(0)
  @Max(200)
  score!: number;

  /** Rounds lost in a row: the number CS2 keeps for the loss bonus */
  @ApiProperty({ example: 1 })
  @IsInt()
  @Min(0)
  @Max(MAX_LOSS_STREAK)
  lossStreak!: number;
}

/** Rounds won by each team in one half of the match. */
@ApiSchema({ description: 'Score of both teams for a completed half' })
export class RestoreHalfScoreDto {
  /** Rounds won by the home team */
  @ApiProperty({ example: 7 })
  @IsInt()
  @Min(0)
  @Max(12)
  home!: number;

  /** Rounds won by the away team */
  @ApiProperty({ example: 5 })
  @IsInt()
  @Min(0)
  @Max(12)
  away!: number;
}

/** One player as he is at the start of the round that is replayed. */
@ApiSchema({ description: 'Player economy, equipment and inventory at the start of the replayed round' })
export class RestorePlayerStateDto {
  /** SteamID64 (`76561198000000001`) or `[U:1:n]` */
  @ApiProperty({ example: '76561198000000001' })
  @IsString()
  steamId!: string;

  /** Name shown, when known */
  @ApiProperty({ required: false, example: 'Alpha_One' })
  @IsOptional()
  @IsString()
  name?: string;

  /** Team of the player */
  @ApiProperty({ enum: ['home', 'away'], example: 'home' })
  @IsIn(['home', 'away'])
  team!: 'home' | 'away';

  /** Money at the start of the round, in dollars */
  @ApiProperty({ example: 4200 })
  @IsInt()
  @Min(0)
  @Max(MAX_MONEY)
  money!: number;

  /** Armour points */
  @ApiProperty({ example: 100 })
  @IsInt()
  @Min(0)
  @Max(100)
  armor!: number;

  /** Helmet */
  @ApiProperty({ example: true })
  @IsBoolean()
  helmet!: boolean;

  /** Defusal kit (counter-terrorists only) */
  @ApiProperty({ example: false })
  @IsBoolean()
  defuseKit!: boolean;

  /** What the player carries, as CS2 class names: the weapons, the equipment and the knives of Valve's item data */
  @ApiProperty({ type: 'array', items: { type: 'string', enum: [...CARRIABLE_ITEMS] }, example: ['weapon_ak47', 'weapon_glock', 'weapon_knife_t'] })
  @IsArray()
  @IsString({ each: true })
  items!: string[];
}

/**
 * Body of POST /api/matches/:id/manual-restore/backup: the state a round is to be put back to. The backend checks every value
 * against the CS2 rules (the sum of the scores, the slots of a player, the bomb...) and answers all the problems at once.
 */
@ApiSchema({ description: 'Full match and player state requested to forge a CS2 round backup VDF file' })
export class RestoreStateDto {
  /** The round to replay (1 = the first round). The two scores add up to this number minus 1 */
  @ApiProperty({ example: 10 })
  @IsInt()
  @Min(1)
  @Max(200)
  round!: number;

  /** The side the home team plays during that round */
  @ApiProperty({ enum: TEAM_SIDES, example: 'CT' })
  @IsIn(TEAM_SIDES)
  homeSide!: TeamSide;

  /** The home team */
  @ApiProperty({ type: () => RestoreTeamStateDto, example: { score: 5, lossStreak: 1 } })
  @ValidateNested()
  @Type(() => RestoreTeamStateDto)
  home!: RestoreTeamStateDto;

  /** The away team */
  @ApiProperty({ type: () => RestoreTeamStateDto, example: { score: 4, lossStreak: 0 } })
  @ValidateNested()
  @Type(() => RestoreTeamStateDto)
  away!: RestoreTeamStateDto;

  /** The players of both teams */
  @ApiProperty({ type: () => [RestorePlayerStateDto], maxItems: MAX_PLAYERS_PER_TEAM * 2 })
  @IsArray()
  @ArrayMaxSize(MAX_PLAYERS_PER_TEAM * 2)
  @ValidateNested({ each: true })
  @Type(() => RestorePlayerStateDto)
  players!: RestorePlayerStateDto[];

  /** The map, e.g. `de_mirage` */
  @ApiProperty({ required: false, example: 'de_inferno' })
  @IsOptional()
  @IsString()
  map?: string;

  /** Rounds 1 to 12 won by each team: needed once 12 rounds are played */
  @ApiProperty({ required: false, type: () => RestoreHalfScoreDto, example: { home: 7, away: 5 } })
  @IsOptional()
  @ValidateNested()
  @Type(() => RestoreHalfScoreDto)
  firstHalf?: RestoreHalfScoreDto;

  /** Rounds 13 to 24 won by each team: needed once 24 rounds are played */
  @ApiProperty({ required: false, type: () => RestoreHalfScoreDto, example: { home: 5, away: 7 } })
  @IsOptional()
  @ValidateNested()
  @Type(() => RestoreHalfScoreDto)
  secondHalf?: RestoreHalfScoreDto;
}

/** The answer: the file, where it goes, how to load it, and what is doubtful. */
@ApiSchema({ description: 'Forged CS2 round backup VDF file and the RCON command to load it' })
export class RestoreBackupDto {
  /** Name to give the file in the game folder of the server */
  @ApiProperty({ example: 'ggcore_round09_20261202-220000.txt' })
  fileName!: string;
  /** The file itself: a CS2 round backup (text) */
  @ApiProperty({ example: '"SaveFile"\n{\n\t"round"\t"9"\n}' })
  content!: string;
  /** The command that loads the file once it is in place */
  @ApiProperty({ example: 'mp_backup_round_load ggcore_round09_20261202-220000.txt' })
  rconCommand!: string;
  /** The round the game goes back to */
  @ApiProperty({ example: 10 })
  round!: number;
  /** What is doubtful but did not stop the file */
  @ApiProperty({ type: [String], example: [] })
  warnings!: string[];
}
