import { execSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { type Command, InvalidArgumentError } from 'commander';
import { parsePositiveInteger } from './aggregate.js';
import {
  type EventSubscriptionCreateParams,
  type EventSubscriptionStatus,
  type EventSubscriptionUpdateParams,
  type EventWebhookParams,
  type EventWebhookRequestFormat,
  type IssueAggregationRuleElement,
  normalizeAlertScope,
  OctoClient,
} from './client.js';
import {
  getBaseUrl,
  getConfigPath,
  getCredentials,
  getDefaultEnv,
  saveToken,
} from './config.js';
import { printOutput } from './output.js';
import { resolveTimeRange } from './time.js';

type IssueIgnoreRulePayload =
  | { type: 'time'; timeRule: { endTime: number } }
  | {
      type: 'appearCount';
      appearRule: {
        appearCount: number;
        timestamp?: number;
        timeWindow?: number;
      };
    }
  | {
      type: 'userCount';
      userRule: {
        userCount: number;
        timestamp?: number;
        timeWindow?: number;
        userField?: string;
      };
    };

type IssueUpdateOptions = {
  ids: string;
  status: string;
  env?: string;
  source: 'log' | 'rum';
  ignoreType?: 'TIME' | 'APPEAR_COUNT' | 'USER_COUNT';
  ignoreEndTime?: string;
  appearCount?: string;
  userCount?: string;
  userField?: string;
  startTimestamp?: string;
  timeWindowMs?: string;
};

type AggregateOptions = {
  agg: AggregateField[];
  group: AggregateGroup[];
};

type AggregateField = {
  field: string;
  operation: string;
};

type AggregateGroup = {
  field: string;
  limit: number;
};

function parseAggregateField(value: string): AggregateField {
  const separator = value.indexOf(':');
  if (separator !== -1 && value.indexOf(':', separator + 1) !== -1) {
    throw new InvalidArgumentError('--agg must use <field[:operation]>');
  }

  const field = separator === -1 ? value : value.slice(0, separator);
  const operation = separator === -1 ? 'count' : value.slice(separator + 1);
  if (!field.trim()) {
    throw new InvalidArgumentError('--agg field must not be empty');
  }
  if (!operation.trim()) {
    throw new InvalidArgumentError('--agg operation must not be empty');
  }
  return { field, operation };
}

function collectAggregateField(
  value: string,
  fields: AggregateField[]
): AggregateField[] {
  return [...fields, parseAggregateField(value)];
}

function parseAggregateGroup(value: string): AggregateGroup {
  const separator = value.indexOf(':');
  const field = separator === -1 ? value : value.slice(0, separator);
  const limit = separator === -1 ? undefined : value.slice(separator + 1);
  if (!field) {
    throw new InvalidArgumentError('--group field must not be empty');
  }

  try {
    return {
      field,
      limit:
        limit === undefined ? 10 : parsePositiveInteger(limit, '--group limit'),
    };
  } catch (error) {
    throw new InvalidArgumentError(
      error instanceof Error ? error.message : String(error)
    );
  }
}

function collectAggregateGroup(
  value: string,
  groups: AggregateGroup[]
): AggregateGroup[] {
  return [...groups, parseAggregateGroup(value)];
}

function buildAggregateFields(opts: AggregateOptions) {
  const aggregationFields = opts.agg.length
    ? opts.agg
    : [{ field: '*', operation: 'count' }];
  const [sortAggregation] = aggregationFields;

  const groupFields = opts.group.map(({ field, limit }) => {
    return {
      field,
      limit,
      sort: {
        field: sortAggregation.field,
        operation: sortAggregation.operation,
        order: 'desc',
      },
    };
  });

  return { aggregationFields, groupFields };
}

function parseEpochMsOrIso(value: string, flagName: string): number {
  if (/^\d+$/.test(value)) {
    return Number.parseInt(value, 10);
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new Error(
      `${flagName} must be epoch milliseconds or an ISO timestamp`
    );
  }
  return parsed;
}

function parseNumericFlag(value: string, flagName: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`${flagName} must be a valid number`);
  }
  return parsed;
}

function parsePageSize(value: string): number {
  const pageSize = parsePositiveInteger(value, '--page-size');
  if (pageSize > 100) {
    throw new Error('--page-size must not exceed 100');
  }
  return pageSize;
}

function parseEventEnvironment(
  value: string | undefined
): 'test' | 'online' | undefined {
  if (value === undefined || value === 'test' || value === 'online') {
    return value;
  }
  throw new Error('--env must be one of: test, online');
}

function parseEventSubscriptionStatus(
  value: string | undefined
): EventSubscriptionStatus | undefined {
  if (value === undefined) return undefined;
  const normalized = value.toUpperCase();
  if (normalized === 'ENABLED' || normalized === 'DISABLED') {
    return normalized;
  }
  throw new Error('--status must be one of: ENABLED, DISABLED');
}

function parseEventWebhookRequestFormat(
  value: string | undefined
): EventWebhookRequestFormat | undefined {
  if (value === undefined) return undefined;
  const normalized = value.toUpperCase();
  if (normalized === 'DEFAULT' || normalized === 'CUSTOM') {
    return normalized;
  }
  throw new Error('--request-format must be one of: DEFAULT, CUSTOM');
}

function readJsonObject<T>(path: string): T {
  const source = path === '-' ? 0 : path;
  const parsed: unknown = JSON.parse(readFileSync(source, 'utf-8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('--file must contain a JSON object');
  }
  return parsed as T;
}

function parseIssueSource(value: string): 'log' | 'rum' {
  if (value === 'log' || value === 'rum') {
    return value;
  }
  throw new Error('--source must be one of: log, rum');
}

function parseAggregationPosition(opts: {
  parentId?: string;
  previousId?: string;
}): { parentElementId?: number; previousElementId?: number } {
  return {
    parentElementId:
      opts.parentId === undefined
        ? undefined
        : opts.parentId === '0'
          ? 0
          : parsePositiveInteger(opts.parentId, '--parent-id'),
    previousElementId:
      opts.previousId === undefined
        ? undefined
        : parsePositiveInteger(opts.previousId, '--previous-id'),
  };
}

function parseIgnoreType(
  value: string
): 'TIME' | 'APPEAR_COUNT' | 'USER_COUNT' {
  if (value === 'TIME' || value === 'APPEAR_COUNT' || value === 'USER_COUNT') {
    return value;
  }
  throw new Error(
    '--ignore-type must be one of: TIME, APPEAR_COUNT, USER_COUNT'
  );
}

function assertNoIgnoreRuleArgs(opts: IssueUpdateOptions): void {
  if (
    opts.ignoreType ||
    opts.ignoreEndTime ||
    opts.appearCount ||
    opts.userCount ||
    opts.userField ||
    opts.startTimestamp ||
    opts.timeWindowMs
  ) {
    throw new Error(
      'ignore rule arguments are only allowed when --status ignored'
    );
  }
}

function buildIssueIgnoreRuleFromOpts(
  opts: IssueUpdateOptions
): IssueIgnoreRulePayload | undefined {
  const hasRuleArg = Boolean(
    opts.ignoreType ||
      opts.ignoreEndTime ||
      opts.appearCount ||
      opts.userCount ||
      opts.userField ||
      opts.startTimestamp ||
      opts.timeWindowMs
  );

  if (opts.status !== 'ignored') {
    assertNoIgnoreRuleArgs(opts);
    return undefined;
  }

  if (!hasRuleArg) {
    return undefined;
  }

  if (!opts.ignoreType) {
    throw new Error(
      '--ignore-type is required when passing ignore rule arguments'
    );
  }

  if (opts.ignoreType === 'TIME') {
    if (!opts.ignoreEndTime) {
      throw new Error('--ignore-end-time is required when --ignore-type TIME');
    }
    if (
      opts.appearCount ||
      opts.userCount ||
      opts.userField ||
      opts.startTimestamp ||
      opts.timeWindowMs
    ) {
      throw new Error(
        'TIME ignore rule does not allow appear/user count arguments'
      );
    }
    return {
      type: 'time',
      timeRule: {
        endTime: parseEpochMsOrIso(opts.ignoreEndTime, '--ignore-end-time'),
      },
    };
  }

  if (opts.ignoreType === 'APPEAR_COUNT') {
    if (!opts.appearCount) {
      throw new Error(
        '--appear-count is required when --ignore-type APPEAR_COUNT'
      );
    }
    if (opts.ignoreEndTime || opts.userCount || opts.userField) {
      throw new Error(
        'APPEAR_COUNT ignore rule only accepts appear-count and window arguments'
      );
    }
    return {
      type: 'appearCount',
      appearRule: {
        appearCount: parseNumericFlag(opts.appearCount, '--appear-count'),
        timestamp: opts.startTimestamp
          ? parseEpochMsOrIso(opts.startTimestamp, '--start-timestamp')
          : undefined,
        timeWindow: opts.timeWindowMs
          ? parseNumericFlag(opts.timeWindowMs, '--time-window-ms')
          : undefined,
      },
    };
  }

  if (!opts.userCount) {
    throw new Error('--user-count is required when --ignore-type USER_COUNT');
  }
  if (opts.ignoreEndTime || opts.appearCount) {
    throw new Error(
      'USER_COUNT ignore rule does not allow TIME or APPEAR_COUNT arguments'
    );
  }
  if (opts.source === 'log' && !opts.userField) {
    throw new Error(
      '--user-field is required when --ignore-type USER_COUNT and --source log'
    );
  }

  return {
    type: 'userCount',
    userRule: {
      userCount: parseNumericFlag(opts.userCount, '--user-count'),
      timestamp: opts.startTimestamp
        ? parseEpochMsOrIso(opts.startTimestamp, '--start-timestamp')
        : undefined,
      timeWindow: opts.timeWindowMs
        ? parseNumericFlag(opts.timeWindowMs, '--time-window-ms')
        : undefined,
      userField: opts.userField,
    },
  };
}

function getClient(): OctoClient {
  const credentials = getCredentials();
  return new OctoClient(getBaseUrl(), credentials);
}

type OutputFormat = 'json' | 'table' | 'jsonl';

export function registerCommands(program: Command): void {
  // ─── login ───────────────────────────────────────────────
  program
    .command('login')
    .description('Configure an Octopus Personal Access Token')
    .requiredOption('--token <token>', 'Personal Access Token')
    .option('--url <url>', 'Base URL')
    .option('--env <env>', 'Default environment')
    .option('--skip-skill', 'Skip global skill installation')
    .action(async (opts) => {
      saveToken(opts.token, opts.url, opts.env);
      console.log(`Token saved to ${getConfigPath()}`);

      if (!opts.skipSkill) {
        console.log('');
        console.log('Installing octo skill globally for AI agents...');
        try {
          execSync(
            'npx reskill@latest install github:kanyun-inc/octo-cli/skills -g -y -a claude-code cursor codex',
            { stdio: 'inherit' }
          );
        } catch {
          console.warn(
            'Skill install failed. Run manually: npx reskill install github:kanyun-inc/octo-cli/skills -g -y -a claude-code cursor'
          );
        }
      }

      console.log('');
      console.log('Done! In any project, tell your AI agent:');
      console.log(
        '  "帮我接入 Octopus 可观测" or "set up Octopus observability"'
      );
      console.log('');
      console.log('Optional: register MCP server for Claude Code:');
      console.log('  npx octo-cli mcp-install');
    });

  // ─── logs search ─────────────────────────────────────────
  const logs = program.command('logs').description('Log operations');

  logs
    .command('search')
    .description('Search logs')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range, e.g. 15m, 1h, 2d')
    .option('--from <time>', 'Start time (epoch ms or ISO)')
    .option('--to <time>', 'End time (epoch ms or ISO)')
    .option('-n, --limit <n>', 'Max results', '50')
    .option('--order <order>', 'asc or desc', 'desc')
    .option('-o, --output <fmt>', 'Output: json, table, jsonl', 'json')
    .option('--scroll-id <id>', 'Pagination scroll ID')
    .action(async (opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.logsSearch({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        query: opts.query,
        limit: Number.parseInt(opts.limit, 10),
        order: opts.order,
        scrollId: opts.scrollId,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  logs
    .command('aggregate')
    .description('Aggregate logs')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option(
      '-a, --agg <field[:op]>',
      'Aggregation (e.g. *:count)',
      collectAggregateField,
      [] as AggregateField[]
    )
    .option(
      '-g, --group <field[:limit]>',
      'Group by field',
      collectAggregateGroup,
      [] as AggregateGroup[]
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const { aggregationFields, groupFields } = buildAggregateFields(opts);
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);

      const data = await client.logsAggregate({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        query: opts.query,
        aggregationFields,
        groupFields: groupFields.length ? groupFields : undefined,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  // ─── alerts ──────────────────────────────────────────────
  const alerts = program.command('alerts').description('Alert operations');

  alerts
    .command('search')
    .description('Search alerts')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option(
      '-s, --status <status>',
      'firing or resolved (omit for all statuses)'
    )
    .option('-p, --priority <p>', 'Priority filter (comma-separated: P0,P1,P2)')
    .option('--service <svc>', 'Service filter (comma-separated)')
    .option('--group-id <id>', 'Alert rule group ID')
    .option('--rule-ids <ids>', 'Comma-separated alert rule IDs')
    .option('--rule-type <type>', 'Alert rule type: log, metric, issue')
    .option('--page <n>', 'Page number')
    .option('-n, --limit <n>', 'Max results', '20')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.alertsSearch({
        from,
        to,
        env: opts.env,
        // The API expects `firing`/`resolved`; omitting it means all statuses.
        // Sending the literal "all" only works by falling through the backend's
        // enum-parse failure, so drop it instead.
        status: opts.status && opts.status !== 'all' ? opts.status : undefined,
        priorities: opts.priority?.split(','),
        query: opts.query,
        services: opts.service?.split(','),
        limit: Number.parseInt(opts.limit, 10),
        pageNo: opts.page ? Number.parseInt(opts.page, 10) : undefined,
        groupId: opts.groupId ? Number.parseInt(opts.groupId, 10) : undefined,
        ruleIds: opts.ruleIds
          ?.split(',')
          .map((id: string) => Number.parseInt(id, 10)),
        alertRuleType: opts.ruleType,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('rules')
    .description('Search alert rules')
    .option('--group-id <id>', 'Alert rule group ID', '-1')
    .option('-e, --env <env>', 'Environment (comma-separated)')
    .option('-p, --priority <p>', 'Priority (comma-separated: P0,P1,P2)')
    .option('-s, --search <input>', 'Search keyword')
    .option('--service <svc>', 'Service')
    .option(
      '--status-list <statuses>',
      'Status filter (comma-separated: enabled,disabled,paused,silenced)'
    )
    .option(
      '--types <types>',
      'Rule type filter (comma-separated: log,metric,issue,rum,llm)'
    )
    .option('--tags <tags>', 'Tag filter (comma-separated)')
    .option('--creator <creator>', 'Creator name')
    .option('--page <n>', 'Page number', '1')
    .option('--page-size <n>', 'Page size', '20')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const data = await client.alertRulesSearch({
        groupId: Number.parseInt(opts.groupId, 10),
        envs: opts.env?.split(','),
        priorities: opts.priority?.split(','),
        searchInput: opts.search,
        service: opts.service,
        statusList: opts.statusList?.split(','),
        types: opts.types?.split(','),
        tags: opts.tags?.split(','),
        creator: opts.creator,
        pageParam: {
          pageNo: Number.parseInt(opts.page, 10),
          pageSize: Number.parseInt(opts.pageSize, 10),
        },
      });
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('groups')
    .description('List all alert groups')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const data = await client.alertGroupsList();
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('rule-details')
    .description('Get alert rule details by IDs')
    .requiredOption(
      '--ids <ids>',
      'Comma-separated alert rule IDs (1-100 positive integers)'
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const ruleIds = opts.ids
        .split(',')
        .map((id: string) => Number(id.trim()));
      const client = getClient();
      const data = await client.alertRuleDetailsSearch(ruleIds);
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('history')
    .description('Read alert rule operation records and their stored snapshots')
    .argument('<ruleId>', 'Alert rule ID (positive integer)')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (ruleId, opts) => {
      const id = parsePositiveInteger(ruleId, 'ruleId');
      const data = await getClient().alertRuleHistory(id);
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('silence')
    .description('Create alert silence')
    .requiredOption('--rule-id <id>', 'Alert rule ID')
    .requiredOption('--alert-id <id>', 'Alert ID')
    .requiredOption('--duration <dur>', 'Silence duration (e.g. 2h)')
    .option('--scope <scope>', 'Silence scope: all or specify', 'all')
    .option(
      '--specify-groups <json>',
      'JSON map of dimension to values, e.g. \'{"service":["a","b"]}\' (scope=specify)'
    )
    .option('--notify', 'Notify users about silence')
    .action(async (opts) => {
      const client = getClient();
      const now = Date.now();
      const { parseDuration } = await import('./time.js');
      const ms = parseDuration(opts.duration);
      const data = await client.alertSilenceCreate({
        ruleId: Number.parseInt(opts.ruleId, 10),
        alertId: Number.parseInt(opts.alertId, 10),
        startTime: now,
        endTime: now + ms,
        scope: normalizeAlertScope(opts.scope),
        specifyGroups: opts.specifyGroups
          ? JSON.parse(opts.specifyGroups)
          : undefined,
        silentlyNotify: !!opts.notify,
      });
      console.log('Silence created');
      if (data) printOutput(data);
    });

  alerts
    .command('create')
    .description('Create alert rules from JSON file')
    .requiredOption(
      '--file <path>',
      'Path to JSON file containing alert rules array'
    )
    .action(async (opts) => {
      const { readFileSync } = await import('node:fs');
      const content = readFileSync(opts.file, 'utf-8');
      const rules = JSON.parse(content);
      const arr = Array.isArray(rules) ? rules : [rules];
      const client = getClient();
      const data = await client.alertRulesCreate(arr);
      console.log('Alert rules created');
      if (data) printOutput(data);
    });

  alerts
    .command('update')
    .description('Completely update an alert rule from its full configuration')
    .argument('<ruleId>', 'Alert rule ID')
    .requiredOption('--file <path>', 'Full rule JSON file, or - for stdin')
    .addHelpText(
      'after',
      '\nRead alerts rule-details first, edit the full configuration, then submit it.\nThe conditions array replaces all conditions; omitted old conditions are deleted.\nOptional closeAlert in the file also closes alerts from the previous rule version.'
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (ruleId, opts) => {
      const id = parsePositiveInteger(ruleId, 'ruleId');
      const rule = readJsonObject<Record<string, unknown>>(opts.file);
      const data = await getClient().alertRuleUpdate(id, rule);
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('close')
    .description('Manually close a fired alert and send close notifications')
    .argument('<alertId>', 'Fired alert ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (alertId, opts) => {
      const id = parsePositiveInteger(alertId, 'alertId');
      const data = await getClient().alertClose(id);
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('assign')
    .description('Assign a fired alert to a user ID or LDAP account')
    .argument('<alertId>', 'Fired alert ID')
    .option(
      '--user-id <id>',
      'Positive assignee user ID; takes precedence over LDAP'
    )
    .option('--ldap <ldap>', 'Assignee LDAP; required without --user-id')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (alertId, opts) => {
      const id = parsePositiveInteger(alertId, 'alertId');
      const assigneeUserId =
        opts.userId === undefined
          ? undefined
          : parsePositiveInteger(opts.userId, '--user-id');
      const data = await getClient().alertAssign(id, {
        assigneeUserId,
        assigneeLdap: opts.ldap,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('unassign')
    .description('Cancel the assignee of a fired alert')
    .argument('<alertId>', 'Fired alert ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (alertId, opts) => {
      const id = parsePositiveInteger(alertId, 'alertId');
      const data = await getClient().alertCancelAssignment(id);
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('claim')
    .description('Claim an unassigned fired alert for the current PAT user')
    .argument('<alertId>', 'Fired alert ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (alertId, opts) => {
      const id = parsePositiveInteger(alertId, 'alertId');
      const data = await getClient().alertClaim(id);
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('delete')
    .description('Delete an alert rule')
    .argument('<ruleId>', 'Alert rule ID')
    .action(async (ruleId) => {
      const client = getClient();
      await client.alertRulesDelete(Number.parseInt(ruleId, 10));
      console.log('Alert rule deleted');
    });

  alerts
    .command('detail')
    .description('Get alert detail')
    .argument('<alertId>', 'Alert ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (alertId, opts) => {
      const client = getClient();
      const data = await client.alertDetail(Number.parseInt(alertId, 10));
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('timeseries')
    .description('Get alert detection timeseries data')
    .argument('<alertId>', 'Alert ID')
    .option('--condition-id <id>', 'Condition ID (default 0)')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (alertId, opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.alertTimeseries({
        alertId: Number.parseInt(alertId, 10),
        from,
        to,
        conditionId: opts.conditionId
          ? Number.parseInt(opts.conditionId, 10)
          : undefined,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('unsilence')
    .description('Delete alert silence')
    .argument('<ruleId>', 'Alert rule ID')
    .action(async (ruleId) => {
      const client = getClient();
      await client.alertSilenceDelete(Number.parseInt(ruleId, 10));
      console.log('Silence deleted');
    });

  alerts
    .command('disable')
    .description('Stop an alert rule from evaluating for a time window')
    .requiredOption('--rule-id <id>', 'Alert rule ID')
    .requiredOption('--duration <dur>', 'Disable duration (e.g. 2h)')
    .option('--start <time>', 'Start time (default: now)')
    .option('--scope <scope>', 'Disable scope: all or specify', 'all')
    .option(
      '--specify-groups <json>',
      'JSON map of dimension to values, e.g. \'{"service":["a","b"]}\' (scope=specify)'
    )
    .option('--reason <text>', 'Disable notification content')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const { parseDuration } = await import('./time.js');
      const startTime = opts.start
        ? resolveTimeRange({ from: opts.start, to: opts.start }).from
        : Date.now();
      const data = await client.alertRuleDisableCreate({
        ruleId: Number.parseInt(opts.ruleId, 10),
        startTime,
        endTime: startTime + parseDuration(opts.duration),
        scope: normalizeAlertScope(opts.scope),
        specifyGroups: opts.specifyGroups
          ? JSON.parse(opts.specifyGroups)
          : undefined,
        disableNotifyContent: opts.reason,
      });
      // The status line goes to stderr so stdout stays a single parseable
      // document for `jq` and other consumers.
      console.error('Disable rule created');
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('disables')
    .description('List disable rules for an alert rule')
    .argument('<ruleId>', 'Alert rule ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (ruleId, opts) => {
      const client = getClient();
      const data = await client.alertRuleDisableList(
        Number.parseInt(ruleId, 10)
      );
      printOutput(data, opts.output as OutputFormat);
    });

  alerts
    .command('enable')
    .description('Delete a disable rule (use the disable id, not the rule id)')
    .argument('<disableId>', 'Disable rule ID — from `alerts disables`')
    .action(async (disableId) => {
      const client = getClient();
      await client.alertRuleDisableDelete(Number.parseInt(disableId, 10));
      console.log('Disable rule deleted');
    });

  // ─── issues ──────────────────────────────────────────────
  const issues = program.command('issues').description('Error tracking issues');

  issues
    .command('search')
    .description('Search issues')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option(
      '-s, --status <status>',
      'unresolved, resolved, ignored, all',
      'unresolved'
    )
    .option('--sort <type>', 'logCount or firstSeen', 'logCount')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.issuesSearch({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        query: opts.query,
        sortType: opts.sort,
        status: opts.status,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  issues
    .command('detail')
    .description('Get issue detail')
    .argument('<issueId>', 'Issue ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (issueId, opts) => {
      const client = getClient();
      const data = await client.issueDetail(issueId);
      printOutput(data, opts.output as OutputFormat);
    });

  issues
    .command('ai-analysis')
    .description(
      'Start AI analysis for a log Issue (RUM Issues are not supported)'
    )
    .addHelpText(
      'after',
      '\nResults are delivered through WeCom; the returned session ID is for correlation\nonly and cannot be queried with an OpenAPI token. Safe to retry while an analysis\nis running because the backend deduplicates repeated requests.'
    )
    .argument('<issueId>', 'Issue ID')
    .option('--context <text>', 'Additional context for the AI analysis')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (issueId, opts) => {
      const client = getClient();
      const data = await client.issueAiAnalysis(issueId, opts.context);
      printOutput(data, opts.output as OutputFormat);
    });

  issues
    .command('assign')
    .description('Batch assign issues to a user ID or LDAP account')
    .option(
      '--user-id <id>',
      'Positive assignee user ID; takes precedence over --user and LDAP'
    )
    .option('--user <userId>', 'Alias for --user-id')
    .option('--ldap <ldap>', 'Assignee LDAP; required without a user ID')
    .requiredOption('--ids <ids>', 'Comma-separated issue IDs')
    .option(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource,
      'log'
    )
    .action(async (opts) => {
      const userId = opts.userId ?? opts.user;
      const assigneeId =
        userId === undefined
          ? undefined
          : parsePositiveInteger(userId, '--user-id');
      const client = getClient();
      await client.issuesBatchAssign({
        assigneeId,
        assigneeLdap: opts.ldap,
        dataSource: opts.source,
        issueIds: opts.ids.split(','),
      });
      console.log('Issues assigned');
    });

  issues
    .command('unassign')
    .description('Cancel the assignee of one Issue')
    .argument('<issueId>', 'Issue ID')
    .option(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource,
      'log'
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (issueId, opts) => {
      const data = await getClient().issueCancelAssignment(
        issueId,
        opts.source
      );
      printOutput(data, opts.output as OutputFormat);
    });

  issues
    .command('update')
    .description('Batch update issue status')
    .requiredOption('--ids <ids>', 'Comma-separated issue IDs')
    .requiredOption('-s, --status <status>', 'unresolved, resolved, or ignored')
    .option('-e, --env <env>', 'Environment')
    .option(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource,
      'log'
    )
    .option(
      '--ignore-type <type>',
      'TIME, APPEAR_COUNT, or USER_COUNT',
      parseIgnoreType
    )
    .option(
      '--ignore-end-time <time>',
      'Epoch ms or ISO timestamp for TIME ignore rule'
    )
    .option(
      '--appear-count <n>',
      'Threshold count for APPEAR_COUNT ignore rule'
    )
    .option('--user-count <n>', 'Threshold count for USER_COUNT ignore rule')
    .option(
      '--user-field <field>',
      'User field name for USER_COUNT ignore rule'
    )
    .option(
      '--start-timestamp <time>',
      'Epoch ms or ISO timestamp for threshold rules'
    )
    .option(
      '--time-window-ms <ms>',
      'Window size in milliseconds for threshold rules'
    )
    .action(async (opts: IssueUpdateOptions) => {
      const client = getClient();
      await client.issuesBatchUpdate({
        dataSource: opts.source,
        env: opts.env ?? getDefaultEnv(),
        issueIds: opts.ids.split(','),
        status: opts.status,
        ignoreRule: buildIssueIgnoreRuleFromOpts(opts),
      });
      console.log('Issues updated');
    });

  issues
    .command('merge')
    .description('Merge issues and return the canonical merge Issue ID')
    .requiredOption('--ids <ids>', 'Comma-separated issue IDs')
    .option(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource,
      'log'
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const data = await client.issuesMerge({
        issueIds: opts.ids.split(','),
        dataSource: opts.source,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  issues
    .command('unmerge')
    .description('Remove child issues from a merge Issue')
    .argument('<mergeIssueId>', 'Merge Issue ID')
    .requiredOption('--ids <ids>', 'Comma-separated child Issue IDs')
    .option(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource,
      'log'
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (mergeIssueId, opts) => {
      const client = getClient();
      const data = await client.issuesUnmerge({
        mergeIssueId,
        childIssueIds: opts.ids.split(','),
        dataSource: opts.source,
      });
      if (!data.mergeIssueExists) {
        console.error(
          'The merge Issue was automatically dissolved because fewer than two children remain'
        );
      }
      printOutput(data, opts.output as OutputFormat);
    });

  issues
    .command('merge-children')
    .description('Get merge children or the canonical parent of a frozen child')
    .argument('<issueId>', 'Issue ID')
    .option(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource,
      'log'
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (issueId, opts) => {
      const client = getClient();
      const data = await client.issueMergeChildren(issueId, opts.source);
      printOutput(data, opts.output as OutputFormat);
    });

  const aggregationRules = issues
    .command('aggregation-rules')
    .description('Manage error-tracking aggregation steps and rules');

  aggregationRules
    .command('list')
    .description('Read the ordered aggregation rule tree and node IDs')
    .requiredOption(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const data = await getClient().issueAggregationRulesList(opts.source);
      printOutput(data, opts.output as OutputFormat);
    });

  aggregationRules
    .command('create')
    .description(
      'Create an enabled aggregation step or rule from a node JSON object'
    )
    .requiredOption(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource
    )
    .requiredOption('--file <path>', 'Node JSON file, or - for stdin')
    .option(
      '--parent-id <id>',
      'Parent step ID; 0 or omitted for a top-level step'
    )
    .option('--previous-id <id>', 'Previous sibling ID; omitted inserts first')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const issuePipelineElement = readJsonObject<IssueAggregationRuleElement>(
        opts.file
      );
      const position = parseAggregationPosition(opts);
      const data = await getClient().issueAggregationRulesCreate({
        dataSource: opts.source,
        issuePipelineElement,
        ...position,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  aggregationRules
    .command('update')
    .description(
      'Replace an aggregation node configuration, preserving position and status'
    )
    .argument('<id>', 'Aggregation node ID')
    .requiredOption(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource
    )
    .requiredOption(
      '--file <path>',
      'Complete editable node JSON file, or - for stdin'
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const nodeId = parsePositiveInteger(id, 'id');
      const issuePipelineElement = readJsonObject<IssueAggregationRuleElement>(
        opts.file
      );
      const data = await getClient().issueAggregationRulesUpdate(nodeId, {
        dataSource: opts.source,
        issuePipelineElement,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  aggregationRules
    .command('delete')
    .description('Delete one aggregation rule or an empty step')
    .argument('<id>', 'Aggregation node ID')
    .requiredOption(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const nodeId = parsePositiveInteger(id, 'id');
      const data = await getClient().issueAggregationRulesDelete(
        nodeId,
        opts.source
      );
      printOutput(data, opts.output as OutputFormat);
    });

  for (const [command, enable] of [
    ['enable', true],
    ['disable', false],
  ] as const) {
    aggregationRules
      .command(command)
      .description(
        `${enable ? 'Enable' : 'Disable'} an aggregation step or rule`
      )
      .argument('<id>', 'Aggregation node ID')
      .requiredOption(
        '--source <src>',
        'Data source: log or rum',
        parseIssueSource
      )
      .option('-o, --output <fmt>', 'Output format', 'json')
      .action(async (id, opts) => {
        const nodeId = parsePositiveInteger(id, 'id');
        const data = await getClient().issueAggregationRulesStatus(
          nodeId,
          enable,
          opts.source
        );
        printOutput(data, opts.output as OutputFormat);
      });
  }

  aggregationRules
    .command('duplicate')
    .description(
      'Copy an aggregation step and its descendants after the source'
    )
    .argument('<sourceId>', 'Source step ID')
    .requiredOption(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (sourceId, opts) => {
      const id = parsePositiveInteger(sourceId, 'sourceId');
      const data = await getClient().issueAggregationRulesDuplicate(
        id,
        opts.source
      );
      printOutput(data, opts.output as OutputFormat);
    });

  aggregationRules
    .command('move')
    .description('Move or reorder an aggregation step or rule')
    .argument('<id>', 'Aggregation node ID')
    .requiredOption(
      '--source <src>',
      'Data source: log or rum',
      parseIssueSource
    )
    .option(
      '--parent-id <id>',
      'Target parent step ID; 0 or omitted for a top-level step'
    )
    .option('--previous-id <id>', 'Previous sibling ID; omitted inserts first')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const nodeId = parsePositiveInteger(id, 'id');
      const position = parseAggregationPosition(opts);
      const data = await getClient().issueAggregationRulesMove({
        id: nodeId,
        dataSource: opts.source,
        ...position,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  // ─── cases ───────────────────────────────────────────────
  const cases = program.command('cases').description('Case operations');

  cases
    .command('list')
    .description('List cases')
    .option('--group-id <id>', 'Case group ID')
    .option('-s, --status <status>', 'todo, doing, or done')
    .option('-p, --priority <priority>', 'NONE, P0, P1, or P2')
    .option('--assigner-id <id>', 'Assignee user ID')
    .option('--input <text>', 'Search by case name')
    .option('--page <n>', 'Page number', '1')
    .option('--page-size <n>', 'Page size', '20')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const data = await client.casesList({
        pageNo: Number.parseInt(opts.page, 10),
        pageSize: Number.parseInt(opts.pageSize, 10),
        groupId: opts.groupId ? Number.parseInt(opts.groupId, 10) : undefined,
        status: opts.status,
        priority: opts.priority,
        assignerId: opts.assignerId
          ? Number.parseInt(opts.assignerId, 10)
          : undefined,
        input: opts.input,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  cases
    .command('create')
    .description('Create a case')
    .requiredOption('--name <name>', 'Case name')
    .requiredOption('--group-id <id>', 'Case group ID')
    .option('-p, --priority <priority>', 'NONE, P0, P1, or P2')
    .option('-s, --status <status>', 'todo, doing, or done')
    .option('--assigner-id <id>', 'Assignee user ID')
    .option('--description <text>', 'Case description')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const data = await client.caseCreate({
        name: opts.name,
        groupId: Number.parseInt(opts.groupId, 10),
        priority: opts.priority,
        status: opts.status,
        assignerId: opts.assignerId
          ? Number.parseInt(opts.assignerId, 10)
          : undefined,
        description: opts.description,
      });
      if (data) printOutput(data, opts.output as OutputFormat);
    });

  cases
    .command('detail')
    .description('Get case detail by ID')
    .argument('<id>', 'Case ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const client = getClient();
      const data = await client.caseDetail(Number.parseInt(id, 10));
      printOutput(data, opts.output as OutputFormat);
    });

  cases
    .command('detail-key')
    .description('Get case detail by CaseKey')
    .argument('<caseKey>', 'Case key')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (caseKey, opts) => {
      const client = getClient();
      const data = await client.caseDetailByKey(caseKey);
      printOutput(data, opts.output as OutputFormat);
    });

  cases
    .command('update')
    .description('Update a case')
    .argument('<id>', 'Case ID')
    .option('--group-id <id>', 'Case group ID')
    .option('-p, --priority <priority>', 'NONE, P0, P1, or P2')
    .option('-s, --status <status>', 'todo, doing, or done')
    .option('--assigner-id <id>', 'Assignee user ID')
    .option('--description <text>', 'Case description')
    .action(async (id, opts) => {
      const client = getClient();
      await client.caseUpdate(Number.parseInt(id, 10), {
        groupId: opts.groupId ? Number.parseInt(opts.groupId, 10) : undefined,
        priority: opts.priority,
        status: opts.status,
        assignerId: opts.assignerId
          ? Number.parseInt(opts.assignerId, 10)
          : undefined,
        description: opts.description,
      });
      console.log('Case updated');
    });

  cases
    .command('delete')
    .description('Delete a case')
    .argument('<id>', 'Case ID')
    .action(async (id) => {
      const client = getClient();
      await client.caseDelete(Number.parseInt(id, 10));
      console.log('Case deleted');
    });

  cases
    .command('link')
    .description('Link an alert or issue to a case')
    .argument('<id>', 'Case ID')
    .requiredOption('--type <type>', 'Relation type: alert or issue')
    .requiredOption('--target-id <id>', 'Alert ID or Issue ID')
    .action(async (id, opts) => {
      const client = getClient();
      await client.caseAddRelation(Number.parseInt(id, 10), {
        type: opts.type,
        targetId: opts.targetId,
      });
      console.log('Case relation added');
    });

  cases
    .command('unlink')
    .description('Remove a case relation')
    .argument('<id>', 'Case ID')
    .argument('<relationId>', 'Relation ID')
    .action(async (id, relationId) => {
      const client = getClient();
      await client.caseDeleteRelation(
        Number.parseInt(id, 10),
        Number.parseInt(relationId, 10)
      );
      console.log('Case relation removed');
    });

  cases
    .command('note')
    .description('Add a case note')
    .argument('<id>', 'Case ID')
    .requiredOption('--text <text>', 'Note text')
    .action(async (id, opts) => {
      const client = getClient();
      await client.caseAddNote(Number.parseInt(id, 10), opts.text);
      console.log('Case note added');
    });

  cases
    .command('note-update')
    .description('Update a case note')
    .argument('<id>', 'Case ID')
    .argument('<noteId>', 'Note ID')
    .requiredOption('--text <text>', 'Note text')
    .action(async (id, noteId, opts) => {
      const client = getClient();
      await client.caseUpdateNote(
        Number.parseInt(id, 10),
        Number.parseInt(noteId, 10),
        opts.text
      );
      console.log('Case note updated');
    });

  cases
    .command('groups')
    .description('List case groups')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const data = await client.caseGroupsAll();
      printOutput(data, opts.output as OutputFormat);
    });

  cases
    .command('group-create')
    .description('Create a case group')
    .requiredOption('--name <name>', 'Case group name')
    .action(async (opts) => {
      const client = getClient();
      await client.caseGroupCreate({ name: opts.name });
      console.log('Case group created');
    });

  // ─── inspection ──────────────────────────────────────────
  const inspection = program
    .command('inspection')
    .description('Inspection report operations');

  inspection
    .command('reports')
    .description('Search inspection reports')
    .option(
      '-q, --query <keyword>',
      'Keyword matching report name or task name'
    )
    .option('--task-id <id>', 'Inspection task ID')
    .option(
      '--task-group <name>',
      'Task group name (user-visible name, not ID)'
    )
    .option('-r, --result <result>', 'Report result: normal or abnormal')
    .option('-l, --last <duration>', 'Time range, e.g. 15m, 1h, 2d')
    .option('--from <time>', 'Create time start (epoch ms or ISO)')
    .option('--to <time>', 'Create time end (epoch ms or ISO)')
    .option('--page <n>', 'Page number', '1')
    .option('-n, --limit <n>', 'Page size (default 10, max 50)', '10')
    .option('-o, --output <fmt>', 'Output: json, table, jsonl', 'json')
    .action(async (opts) => {
      const client = getClient();
      const range =
        opts.last || opts.from || opts.to ? resolveTimeRange(opts) : undefined;
      const data = await client.inspectionReportsSearch({
        pageNo: Number.parseInt(opts.page, 10),
        pageSize: Number.parseInt(opts.limit, 10),
        keyword: opts.query,
        taskId: opts.taskId ? Number.parseInt(opts.taskId, 10) : undefined,
        taskGroupName: opts.taskGroup,
        result: opts.result,
        startCreateTime: range?.from,
        endCreateTime: range?.to,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  // ─── trace ───────────────────────────────────────────────
  const trace = program.command('trace').description('Trace operations');

  trace
    .command('search')
    .description('Search trace spans')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '15m')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option('-n, --limit <n>', 'Max results', '50')
    .option('--order <order>', 'asc or desc', 'desc')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.traceSpanList({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        query: opts.query,
        limit: Number.parseInt(opts.limit, 10),
        order: opts.order,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  trace
    .command('aggregate')
    .description('Aggregate trace spans')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '15m')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option(
      '-a, --agg <field[:op]>',
      'Aggregation',
      collectAggregateField,
      [] as AggregateField[]
    )
    .option(
      '-g, --group <field[:limit]>',
      'Group by',
      collectAggregateGroup,
      [] as AggregateGroup[]
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const { aggregationFields, groupFields } = buildAggregateFields(opts);
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);

      const data = await client.traceAggregate({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        query: opts.query,
        aggregationFields,
        groupFields: groupFields.length ? groupFields : undefined,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  // ─── metrics ─────────────────────────────────────────────
  const metrics = program.command('metrics').description('Metric operations');

  metrics
    .command('query')
    .description('Query metrics timeseries')
    .argument('<queries...>', 'Metric queries (e.g. "sum(test{}.as_count)")')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option('--points <n>', 'Number of data points', '150')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (queryArgs: string[], opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);

      const queries = queryArgs.map((q, i) => ({
        id: String.fromCharCode(65 + i), // A, B, C...
        query: q,
        dataSource: 'metric',
      }));

      const data = await client.metricsTimeseries({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        pointCount: Number.parseInt(opts.points, 10),
        queries,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  metrics
    .command('point')
    .description('Query single metric point')
    .argument('<queries...>', 'Metric queries')
    .option('-e, --env <env>', 'Environment')
    .option('--at <time>', 'Point-in-time (default: now)')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (queryArgs: string[], opts) => {
      const client = getClient();
      const to = opts.at ? new Date(opts.at).getTime() : Date.now();

      const queries = queryArgs.map((q, i) => ({
        id: String.fromCharCode(65 + i),
        query: q,
        dataSource: 'metric',
      }));

      const data = await client.metricsQuery({
        env: opts.env ?? getDefaultEnv(),
        to,
        queries,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  // ─── services ────────────────────────────────────────────
  const services = program
    .command('services')
    .description('Service/APM operations');

  services
    .command('list')
    .description('List services')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.servicesList({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  services
    .command('entries')
    .description('List service entries')
    .argument('<service>', 'Service name')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (service, opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.servicesEntries({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        service,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  services
    .command('topo')
    .description('Service topology graph')
    .argument('<service>', 'Service name')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (service, opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.servicesTopology({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        service,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  // ─── llm ─────────────────────────────────────────────────
  program
    .command('llm')
    .description('Query LLM spans')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option('-n, --limit <n>', 'Page size', '20')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.llmList({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        query: opts.query,
        pageSize: Number.parseInt(opts.limit, 10),
      });
      printOutput(data, opts.output as OutputFormat);
    });

  // ─── rum ─────────────────────────────────────────────────
  const rum = program.command('rum').description('RUM operations');

  rum
    .command('list')
    .description('List RUM events')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option('-n, --limit <n>', 'Page size', '20')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.rumList({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        query: opts.query,
        pageSize: Number.parseInt(opts.limit, 10),
      });
      printOutput(data, opts.output as OutputFormat);
    });

  rum
    .command('detail')
    .description('Get RUM event detail')
    .argument('<id>', 'RUM event ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const client = getClient();
      const data = await client.rumDetail(id);
      printOutput(data, opts.output as OutputFormat);
    });

  rum
    .command('aggregate')
    .description('Aggregate RUM events')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option(
      '-a, --agg <field[:op]>',
      'Aggregation (e.g. *:count)',
      collectAggregateField,
      [] as AggregateField[]
    )
    .option(
      '-g, --group <field[:limit]>',
      'Group by field',
      collectAggregateGroup,
      [] as AggregateGroup[]
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const { aggregationFields, groupFields } = buildAggregateFields(opts);
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.rumAggregate({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        query: opts.query,
        aggregationField: aggregationFields,
        groupFieldList: groupFields.length ? groupFields : undefined,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  // ─── events ──────────────────────────────────────────────
  const events = program.command('events').description('Event operations');

  events
    .command('list', { isDefault: true })
    .description('Query events')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option('-n, --limit <n>', 'Page size', '20')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.eventList({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        query: opts.query,
        pageSize: Number.parseInt(opts.limit, 10),
      });
      printOutput(data, opts.output as OutputFormat);
    });

  events
    .command('aggregate')
    .description('Aggregate events')
    .option('-q, --query <query>', 'Query string')
    .option('-e, --env <env>', 'Environment')
    .option('-l, --last <duration>', 'Time range', '1h')
    .option('--from <time>', 'Start time')
    .option('--to <time>', 'End time')
    .option(
      '-a, --agg <field[:op]>',
      'Aggregation (e.g. *:count)',
      collectAggregateField,
      [] as AggregateField[]
    )
    .option(
      '-g, --group <field[:limit]>',
      'Group by field',
      collectAggregateGroup,
      [] as AggregateGroup[]
    )
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const { aggregationFields, groupFields } = buildAggregateFields(opts);
      const client = getClient();
      const { from, to } = resolveTimeRange(opts);
      const data = await client.eventAggregate({
        env: opts.env ?? getDefaultEnv(),
        from,
        to,
        query: opts.query,
        aggregationField: aggregationFields,
        groupFieldList: groupFields.length ? groupFields : undefined,
      });
      printOutput(data, opts.output as OutputFormat);
    });

  // ─── event subscriptions ────────────────────────────────
  const eventSubscriptions = program
    .command('event-subscriptions')
    .description('Event subscription operations');

  eventSubscriptions
    .command('list')
    .description('List event subscriptions')
    .option('-k, --keyword <keyword>', 'Search by subscription name')
    .option('-e, --env <env>', 'Environment: test or online')
    .option('-s, --status <status>', 'Status: ENABLED or DISABLED')
    .option('--page <n>', 'Page number', '1')
    .option('--page-size <n>', 'Page size (maximum 100)', '20')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const data = await client.eventSubscriptionsList({
        keyword: opts.keyword,
        environment: parseEventEnvironment(opts.env),
        status: parseEventSubscriptionStatus(opts.status),
        pageNo: parsePositiveInteger(opts.page, '--page'),
        pageSize: parsePageSize(opts.pageSize),
      });
      printOutput(data, opts.output as OutputFormat);
    });

  eventSubscriptions
    .command('detail')
    .description('Get an event subscription')
    .argument('<id>', 'Event subscription ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const client = getClient();
      const data = await client.eventSubscriptionDetail(
        parsePositiveInteger(id, 'id')
      );
      printOutput(data, opts.output as OutputFormat);
    });

  eventSubscriptions
    .command('create')
    .description('Create a disabled event subscription from a JSON object')
    .requiredOption('--file <path>', 'JSON file path, or - for stdin')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const params = readJsonObject<EventSubscriptionCreateParams>(opts.file);
      const data = await client.eventSubscriptionCreate(params);
      printOutput(data, opts.output as OutputFormat);
    });

  eventSubscriptions
    .command('update')
    .description('Update an event subscription from a JSON object')
    .argument('<id>', 'Event subscription ID')
    .requiredOption('--file <path>', 'JSON file path, or - for stdin')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const client = getClient();
      const params = readJsonObject<EventSubscriptionUpdateParams>(opts.file);
      const data = await client.eventSubscriptionUpdate(
        parsePositiveInteger(id, 'id'),
        params
      );
      printOutput(data, opts.output as OutputFormat);
    });

  eventSubscriptions
    .command('enable')
    .description('Enable an event subscription')
    .argument('<id>', 'Event subscription ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const client = getClient();
      const data = await client.eventSubscriptionUpdateStatus(
        parsePositiveInteger(id, 'id'),
        'ENABLED'
      );
      printOutput(data, opts.output as OutputFormat);
    });

  eventSubscriptions
    .command('disable')
    .description('Disable an event subscription')
    .argument('<id>', 'Event subscription ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const client = getClient();
      const data = await client.eventSubscriptionUpdateStatus(
        parsePositiveInteger(id, 'id'),
        'DISABLED'
      );
      printOutput(data, opts.output as OutputFormat);
    });

  eventSubscriptions
    .command('delete')
    .description('Delete an event subscription')
    .argument('<id>', 'Event subscription ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const parsedId = parsePositiveInteger(id, 'id');
      const client = getClient();
      await client.eventSubscriptionDelete(parsedId);
      printOutput({ id: parsedId, deleted: true }, opts.output as OutputFormat);
    });

  // ─── event webhooks ─────────────────────────────────────
  const eventWebhooks = program
    .command('event-webhooks')
    .description('Event webhook operations');

  eventWebhooks
    .command('list')
    .description('List event webhooks')
    .option('-k, --keyword <keyword>', 'Search by webhook name')
    .option(
      '-r, --request-format <format>',
      'Request format: DEFAULT or CUSTOM'
    )
    .option('--page <n>', 'Page number', '1')
    .option('--page-size <n>', 'Page size (maximum 100)', '20')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const data = await client.eventWebhooksList({
        keyword: opts.keyword,
        requestFormat: parseEventWebhookRequestFormat(opts.requestFormat),
        pageNo: parsePositiveInteger(opts.page, '--page'),
        pageSize: parsePageSize(opts.pageSize),
      });
      printOutput(data, opts.output as OutputFormat);
    });

  eventWebhooks
    .command('detail')
    .description('Get an event webhook')
    .argument('<id>', 'Event webhook ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const client = getClient();
      const data = await client.eventWebhookDetail(
        parsePositiveInteger(id, 'id')
      );
      printOutput(data, opts.output as OutputFormat);
    });

  eventWebhooks
    .command('create')
    .description('Create an event webhook from a JSON object')
    .requiredOption('--file <path>', 'JSON file path, or - for stdin')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const params = readJsonObject<EventWebhookParams>(opts.file);
      const data = await client.eventWebhookCreate(params);
      printOutput(data, opts.output as OutputFormat);
    });

  eventWebhooks
    .command('update')
    .description('Update an event webhook from a JSON object')
    .argument('<id>', 'Event webhook ID')
    .requiredOption('--file <path>', 'JSON file path, or - for stdin')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const client = getClient();
      const params = readJsonObject<EventWebhookParams>(opts.file);
      const data = await client.eventWebhookUpdate(
        parsePositiveInteger(id, 'id'),
        params
      );
      printOutput(data, opts.output as OutputFormat);
    });

  eventWebhooks
    .command('test')
    .description('Send a test request using an event webhook JSON object')
    .requiredOption('--file <path>', 'JSON file path, or - for stdin')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (opts) => {
      const client = getClient();
      const params = readJsonObject<EventWebhookParams>(opts.file);
      const data = await client.eventWebhookTest(params);
      printOutput(data, opts.output as OutputFormat);
    });

  eventWebhooks
    .command('delete')
    .description('Delete an event webhook')
    .argument('<id>', 'Event webhook ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (id, opts) => {
      const parsedId = parsePositiveInteger(id, 'id');
      const client = getClient();
      await client.eventWebhookDelete(parsedId);
      printOutput({ id: parsedId, deleted: true }, opts.output as OutputFormat);
    });

  // ─── dashboards ─────────────────────────────────────────
  const dashboards = program
    .command('dashboards')
    .description('Create, read and update dashboards');

  dashboards
    .command('create')
    .description('Create a dashboard from a JSON object')
    .requiredOption('--file <path>', 'Dashboard JSON file, or - for stdin')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .addHelpText(
      'after',
      '\nProvide a non-blank title and an existing folder or space ID in parent. The personal folder (-1) is unsupported.\nOmit top-level id, version and isSystem. Returns id, title and parent.'
    )
    .action(async (opts) => {
      const dashboard = readJsonObject<Record<string, unknown>>(opts.file);
      const data = await getClient().dashboardCreate(dashboard);
      printOutput(data, opts.output as OutputFormat);
    });

  dashboards
    .command('detail')
    .description('Read the complete configuration of a dashboard')
    .argument('<dashboardId>', 'Dashboard ID')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (dashboardId, opts) => {
      const id = parsePositiveInteger(dashboardId, 'dashboardId');
      const data = await getClient().dashboardDetail(id);
      printOutput(data, opts.output as OutputFormat);
    });

  dashboards
    .command('update')
    .description('Replace a dashboard configuration from its full JSON object')
    .argument('<dashboardId>', 'Dashboard ID')
    .requiredOption('--file <path>', 'Full dashboard JSON file, or - for stdin')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .addHelpText(
      'after',
      '\nRead dashboards detail first, edit the full configuration, then submit it.\nThis is a complete PUT, not a partial update: omitted configuration fields may be cleared.\nRequires PAT ownership permission; read access alone does not grant update permission.\nKeep the original parent: this endpoint does not move folders. version is not checked.\nReturns id, title and parent; read detail again to verify the saved configuration.'
    )
    .action(async (dashboardId, opts) => {
      const id = parsePositiveInteger(dashboardId, 'dashboardId');
      const dashboard = readJsonObject<Record<string, unknown>>(opts.file);
      const data = await getClient().dashboardUpdate(id, dashboard);
      printOutput(data, opts.output as OutputFormat);
    });

  // ─── users ───────────────────────────────────────────────
  program
    .command('users')
    .description('Search users')
    .argument('<names...>', 'User names to search')
    .option('-o, --output <fmt>', 'Output format', 'json')
    .action(async (names: string[], opts) => {
      const client = getClient();
      const data = await client.usersSearch(names);
      printOutput(data, opts.output as OutputFormat);
    });
}
