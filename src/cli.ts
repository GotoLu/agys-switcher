#!/usr/bin/env node
import { MacOSKeychainAdapter } from './core/keychain.js';
import { startGoogleOAuthLogin } from './core/oauth.js';
import { resolveAppPaths } from './core/paths.js';
import {
  countRunningAgyCliProcesses,
  isAntigravityDesktopRunning,
  restartAntigravityDesktop,
  startAntigravityDesktop,
  stopAntigravityDesktop,
} from './core/process.js';
import {
  type AccountQuotaSummary,
  type QuotaGroup,
  fetchAccountQuota,
  formatPercent,
  formatResetDisplay,
  refreshOAuthTokenIfNeeded,
} from './core/quota.js';
import { AccountManager, MissingKeychainBindingError } from './core/snapshot.js';
import type { AccountMeta } from './types.js';
import {
  askText,
  confirm,
  isInteractiveTty,
  padVisibleEnd,
  selectOption,
  style,
  visibleWidth,
  waitForEnter,
} from './ui/prompt.js';

function printHelp(): void {
  console.log(`${style.bold('agy-account (agys)')} -- Antigravity 客户端 & agy CLI 本地多账号切换器

${style.bold('用法:')}
  agys                         进入循环交互式操作菜单（终端下）
  agys add [alias] [--email]   发起 Google OAuth 浏览器授权并添加新账号
  agys save [alias] [--email]  将当前已登录账号加密保存为别名
  agys use [alias|-] [--restart | --no-restart]
                               切换到指定账号（不填则交互选择并显示 5h/周额度）
  agys ls [--no-quota] [-d|--detail]
                               列出所有已保存账号及实时 5 小时/周额度（-d 展开模型明细）
  agys quota [--brief]         查看所有账号的多组模型额度明细（--brief 仅显示摘要）
  agys current                 显示当前激活账号
  agys inspect                 检查本机凭证存储位置与当前登录状态（不输出密钥）
  agys rm [alias] [-y|--yes]   删除指定账号快照
  agys help                    显示此帮助信息
`);
}

function parseFlagValue(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function formatShortTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', { hour12: false });
}

type QuotaLookupResult =
  | { status: 'ok'; summary: AccountQuotaSummary }
  | { status: 'no-oauth' }
  | { status: 'error'; message: string };

async function fetchQuotasForAccounts(
  manager: AccountManager,
  accounts: AccountMeta[],
): Promise<Map<string, QuotaLookupResult>> {
  const results = new Map<string, QuotaLookupResult>();

  await Promise.all(
    accounts.map(async (acc) => {
      const oauth = manager.getOAuthCredentials(acc.alias);
      if (!oauth) {
        results.set(acc.alias, { status: 'no-oauth' });
        return;
      }

      try {
        const { oauth: activeOAuth, refreshed } = await refreshOAuthTokenIfNeeded(oauth);
        if (refreshed) {
          manager.updateOAuthCredentials(acc.alias, activeOAuth);
        }
        const summary = await fetchAccountQuota(activeOAuth.accessToken);
        if (summary.error) {
          results.set(acc.alias, { status: 'error', message: summary.error });
        } else {
          results.set(acc.alias, { status: 'ok', summary });
        }
      } catch (err) {
        results.set(acc.alias, {
          status: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  return results;
}

function colorizeFraction(fraction: number | null, text: string): string {
  if (fraction === null) return text;
  if (fraction >= 0.5) return style.green(text);
  if (fraction >= 0.2) return style.yellow(text);
  return style.red(text);
}

interface QuotaInlineColumns {
  fiveHourCol: string;
  weeklyCol: string;
  fallback?: string;
}

function buildQuotaColumns(
  result: QuotaLookupResult | undefined,
  includeReset = true,
): QuotaInlineColumns {
  if (!result || result.status === 'no-oauth') {
    return { fiveHourCol: '', weeklyCol: '', fallback: style.yellow('未绑定 OAuth') };
  }
  if (result.status === 'error') {
    return { fiveHourCol: '', weeklyCol: '', fallback: style.red(`额度查询失败(${result.message})`) };
  }

  const { fiveHourRemaining, fiveHourResetTime, weeklyRemaining, weeklyResetTime } = result.summary;
  const h5PctRaw = formatPercent(fiveHourRemaining).padStart(4);
  const wkPctRaw = formatPercent(weeklyRemaining).padStart(4);
  const h5Pct = colorizeFraction(fiveHourRemaining, h5PctRaw);
  const wkPct = colorizeFraction(weeklyRemaining, wkPctRaw);

  const h5Reset = includeReset ? formatResetDisplay(fiveHourResetTime) : null;
  const wkReset = includeReset ? formatResetDisplay(weeklyResetTime) : null;

  const fiveHourCol = h5Reset ? `5h: ${h5Pct} (${h5Reset})` : `5h: ${h5Pct}`;
  const weeklyCol = wkReset ? `周: ${wkPct} (${wkReset})` : `周: ${wkPct}`;
  return { fiveHourCol, weeklyCol };
}

function formatAlignedQuotaMap(
  accounts: AccountMeta[],
  quotas: Map<string, QuotaLookupResult>,
  includeReset = true,
): Map<string, string> {
  const partsMap = new Map<string, QuotaInlineColumns>();
  let maxFiveHourWidth = 0;

  for (const acc of accounts) {
    const cols = buildQuotaColumns(quotas.get(acc.alias), includeReset);
    partsMap.set(acc.alias, cols);
    if (!cols.fallback) {
      maxFiveHourWidth = Math.max(maxFiveHourWidth, visibleWidth(cols.fiveHourCol));
    }
  }

  const formatted = new Map<string, string>();
  for (const acc of accounts) {
    const cols = partsMap.get(acc.alias)!;
    if (cols.fallback) {
      formatted.set(acc.alias, cols.fallback);
    } else {
      formatted.set(
        acc.alias,
        `${padVisibleEnd(cols.fiveHourCol, maxFiveHourWidth)} | ${cols.weeklyCol}`,
      );
    }
  }
  return formatted;
}

function printQuotaGroupDetails(groups: QuotaGroup[]): void {
  if (groups.length === 0) {
    console.log(style.dim('      (无模型分组额度明细)'));
    return;
  }

  const allBuckets = groups.flatMap((g) => g.buckets);
  const maxBucketNameWidth = Math.max(
    ...allBuckets.map((b) => visibleWidth(b.displayName || b.bucketId || 'Unknown')),
    12,
  );

  groups.forEach((group, groupIdx) => {
    const isLastGroup = groupIdx === groups.length - 1;
    const branch = isLastGroup ? '└─' : '├─';
    const childPrefix = isLastGroup ? '   ' : '│  ';
    console.log(`      ${style.dim(branch)} ${style.bold(group.displayName)}`);

    if (group.buckets.length === 0) {
      console.log(`      ${style.dim(`${childPrefix}  (无额度项)`)}`);
      return;
    }

    for (const bucket of group.buckets) {
      const name = padVisibleEnd(bucket.displayName || bucket.bucketId || 'Unknown', maxBucketNameWidth);
      const pctRaw = formatPercent(bucket.remainingFraction).padStart(4);
      const pct = colorizeFraction(bucket.remainingFraction, pctRaw);
      const reset = formatResetDisplay(bucket.resetTime);
      const resetText = reset ? `  (${reset})` : '';
      console.log(`      ${style.dim(childPrefix)}  ${style.cyan('•')} ${name}  ${pct}${resetText}`);
    }
  });
}

function printInspect(manager: AccountManager): void {
  const info = manager.inspect();
  console.log(style.bold('\n=== 本机 Antigravity 凭证测绘 ==='));
  console.log(`当前激活别名:   ${info.activeAlias ? style.cyan(info.activeAlias) : '(未记录)'}`);
  console.log(
    `匹配已保存别名: ${info.matchedAlias ? style.green(info.matchedAlias) : style.yellow('(未匹配，建议先 save 保存)')}`,
  );
  console.log(`识别邮箱:       ${info.detectedEmail ?? '(未识别)'}`);
  console.log(`状态指纹:       ${info.fingerprint}`);

  console.log(style.bold('\n[macOS Keychain 命中条目]'));
  if (info.keychainEntries.length === 0) {
    console.log(style.yellow('  (未找到 gemini / antigravity.plugins 条目)'));
  } else {
    for (const item of info.keychainEntries) {
      console.log(`  ${style.cyan('•')} service=${style.bold(item.service)}  account=${item.account}`);
    }
  }

  console.log(style.bold('\n[本地状态文件]'));
  for (const file of info.stateFiles) {
    const status = file.exists ? style.green(`存在 (${file.sizeBytes} B)`) : '(不存在)';
    console.log(`  ${style.cyan('•')} [${file.key}] ${file.path} -> ${status}`);
  }

  const running = isAntigravityDesktopRunning();
  console.log(`\nAntigravity Desktop 运行中: ${running ? style.green('是') : '否'}\n`);
}

async function printList(
  manager: AccountManager,
  options: { withQuota?: boolean; detail?: boolean } = {},
): Promise<void> {
  const withQuota = options.withQuota ?? true;
  const detail = Boolean(options.detail) && withQuota;
  const { activeAlias, previousAlias, accounts } = manager.list();
  if (accounts.length === 0) {
    console.log(style.yellow('\n暂无已保存的账号。请选择「添加新账号 (OAuth)」或「保存当前账号」。'));
    return;
  }

  let quotas = new Map<string, QuotaLookupResult>();
  if (withQuota) {
    process.stdout.write(style.cyan('\n正在查询各账号 5 小时与周额度...\n'));
    quotas = await fetchQuotasForAccounts(manager, accounts);
  }

  const maxAliasWidth = Math.max(...accounts.map((a) => visibleWidth(a.alias)), 6);
  const maxEmailWidth = Math.max(
    ...accounts.map((a) => visibleWidth(a.email ?? '(未备注邮箱)')),
    16,
  );
  const alignedQuotaMap = withQuota ? formatAlignedQuotaMap(accounts, quotas, true) : new Map<string, string>();

  console.log(style.bold(detail ? '\n已保存的账号（含模型额度明细）:' : '\n已保存的账号:'));
  for (const acc of accounts) {
    const isActive = acc.alias === activeAlias;
    const isPrev = acc.alias === previousAlias;
    const marker = isActive ? style.green('●') : isPrev ? style.yellow('○') : ' ';
    const aliasPadded = padVisibleEnd(acc.alias, maxAliasWidth);
    const aliasText = isActive ? style.cyan(style.bold(aliasPadded)) : aliasPadded;
    const emailText = padVisibleEnd(acc.email ?? '(未备注邮箱)', maxEmailWidth);
    const tag = isActive
      ? style.green('[当前]')
      : isPrev
        ? style.yellow('[上次]')
        : '      ';
    const tailText = withQuota
      ? `  ${alignedQuotaMap.get(acc.alias) ?? ''}`
      : `  [${formatShortTime(acc.updatedAt)}]`;
    console.log(`  ${marker} ${aliasText}  ${emailText}  ${tag}${tailText}`);

    if (detail) {
      const result = quotas.get(acc.alias);
      if (result?.status === 'ok') {
        printQuotaGroupDetails(result.summary.groups);
      }
      console.log('');
    }
  }
  if (!detail) {
    console.log('');
  }
}

async function handleSave(manager: AccountManager, aliasArg?: string, emailArg?: string): Promise<boolean> {
  let alias = aliasArg;
  let email = emailArg;

  if (!alias) {
    if (!isInteractiveTty()) {
      throw new Error('请指定别名，例如: agys save pro1');
    }
    const info = manager.inspect();
    const suggested = info.matchedAlias ?? `pro${manager.list().accounts.length + 1}`;
    alias = await askText('请输入账号别名 (仅限字母/数字/_/-)', suggested);
    if (!email) {
      const detected = info.detectedEmail ?? undefined;
      const inputEmail = await askText('备注邮箱 (可选，直接回车跳过)', detected);
      if (inputEmail) email = inputEmail;
    }
  }

  const meta = manager.save(alias, email);
  console.log(
    `${style.green('✔')} 已加密保存账号 ${style.bold(meta.alias)}${meta.email ? ` (${meta.email})` : ''} [指纹: ${meta.fingerprint}]`,
  );
  return true;
}

function suggestAliasFromEmail(email: string | null, fallbackIndex: number): string {
  if (email) {
    const local = email.split('@')[0]?.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 24);
    if (local) return local;
  }
  return `pro${fallbackIndex}`;
}

async function bindClientKeychainInteractively(
  manager: AccountManager,
  alias: string,
  email: string | null,
): Promise<boolean> {
  const info = manager.inspect();
  if (info.keychainEntries.length > 0 && !info.matchedAlias) {
    console.log(style.yellow('\n⚠ 检测到本机当前客户端登录态尚未保存进 Vault。'));
    const saveFirst = await confirm('是否先保存当前客户端账号，再继续绑定新账号？', true);
    if (saveFirst) {
      await handleSave(manager);
    }
  }

  const { autoBackedUp } = manager.clearLiveSession();
  if (autoBackedUp) {
    console.log(style.yellow('已自动将原客户端登录态备份为 "_auto_backup"。'));
  }

  console.log(style.cyan(`\n--- 绑定客户端登录态: ${alias}${email ? ` (${email})` : ''} ---`));
  console.log(`1. 请另开一个终端运行 ${style.bold('agy')}（或在 Antigravity 桌面端中）登录 ${style.bold(email ?? '该账号')}；`);
  console.log('2. 登录完成后回到这里按回车，即可自动捕获客户端登录态并与 OAuth 凭证合并。\n');

  if (isAntigravityDesktopRunning()) {
    const restartNow = await confirm('检测到 Antigravity Desktop 正在运行，是否重启它以弹出登录界面？', false);
    if (restartNow) {
      restartAntigravityDesktop();
    }
  }

  while (true) {
    await waitForEnter(`完成 ${alias} 的客户端/agy 登录后，按回车键捕获并合并（或 Ctrl+C 取消）...`);
    const afterInfo = manager.inspect();
    if (afterInfo.keychainEntries.length === 0) {
      console.log(style.yellow('⚠ 暂未检测到客户端 Keychain 登录态，请确认已完成 agy 或桌面端登录。'));
      const retry = await confirm('是否继续等待重试？', true);
      if (!retry) {
        console.log('已跳过绑定。你随时可通过「切换账号」或再次登录后执行 save 来完成绑定。');
        return false;
      }
      continue;
    }

    const merged = manager.save(alias, email ?? undefined);
    console.log(
      `${style.green('✔')} 已合并绑定客户端登录态到 ${style.cyan(style.bold(merged.alias))}${merged.email ? ` (${merged.email})` : ''}！`,
    );
    return true;
  }
}

async function handleAdd(manager: AccountManager, aliasArg?: string, emailArg?: string): Promise<boolean> {
  console.log(style.cyan('\n--- 启动 Google OAuth2 浏览器授权 ---'));
  console.log('正在启动本地回调服务并打开浏览器，请在浏览器中选择目标 Google AI Pro 账号并授权...\n');

  const oauth = await startGoogleOAuthLogin({
    onAuthUrl: (url) => {
      console.log('若浏览器未自动打开，请手动复制以下链接到浏览器完成授权:');
      console.log(style.cyan(url));
      console.log('');
    },
  });

  console.log(
    `${style.green('✔')} OAuth 授权成功！账号邮箱: ${style.bold(oauth.email ?? '(未返回邮箱)')}`,
  );

  let alias = aliasArg;
  if (!alias) {
    if (!isInteractiveTty()) {
      alias = suggestAliasFromEmail(oauth.email, manager.list().accounts.length + 1);
    } else {
      const suggested = suggestAliasFromEmail(oauth.email, manager.list().accounts.length + 1);
      alias = await askText('请输入该账号的保存别名 (仅限字母/数字/_/-)', suggested);
    }
  }

  const meta = manager.saveOAuthAccount(alias, oauth, {
    includeLiveKeychain: false,
    emailOverride: emailArg,
  });

  console.log(
    `${style.green('✔')} 已加密保存账号 ${style.cyan(style.bold(meta.alias))}${meta.email ? ` (${meta.email})` : ''} [OAuth + Keychain 已就绪]`,
  );

  if (isInteractiveTty()) {
    const switchNow = await confirm(`是否立即切换到新账号 "${meta.alias}"？`, false);
    if (switchNow) {
      await handleUse(manager, meta.alias);
    }
  }

  return true;
}

async function handleUse(
  manager: AccountManager,
  targetArg?: string,
  options: { restart?: boolean; noRestart?: boolean } = {},
): Promise<boolean> {
  let target = targetArg;

  if (!target) {
    if (!isInteractiveTty()) {
      throw new Error('请指定目标别名或 "-"，例如: agys use pro2');
    }
    const { activeAlias, previousAlias, accounts } = manager.list();
    if (accounts.length === 0) {
      console.log(style.yellow('\n暂无已保存的账号，请先选择「添加新账号 (OAuth)」或「保存当前账号」。'));
      return true;
    }

    process.stdout.write(style.cyan('\n正在查询各账号 5 小时与周额度...\n'));
    const quotas = await fetchQuotasForAccounts(manager, accounts);
    const alignedQuotaMap = formatAlignedQuotaMap(accounts, quotas, true);
    const maxAliasWidth = Math.max(...accounts.map((a) => visibleWidth(a.alias)), 4);
    const maxEmailWidth = Math.max(
      ...accounts.map((a) => visibleWidth(a.email ?? '未备注邮箱')),
      14,
    );

    const defaultIndex = Math.max(
      0,
      accounts.findIndex((a) => a.alias === activeAlias),
    );
    const chosen = await selectOption(
      '选择要切换的 Google AI Pro 账号',
      accounts.map((acc) => {
        const badges: string[] = [];
        if (acc.alias === activeAlias) badges.push('当前');
        if (acc.alias === previousAlias) badges.push('上次');
        const badgeText = padVisibleEnd(badges.length > 0 ? `[${badges.join('/')}]` : '', 6);
        const emailText = padVisibleEnd(acc.email ?? '未备注邮箱', maxEmailWidth);
        const quotaInline = alignedQuotaMap.get(acc.alias) ?? '';
        return {
          label: padVisibleEnd(acc.alias, maxAliasWidth),
          hint: `${badgeText} ${emailText} | ${quotaInline}`,
          value: acc.alias,
        };
      }),
      defaultIndex,
      'Esc/q 返回上一级',
    );
    if (!chosen) {
      // Esc / q returns directly to the previous menu without extra prompt.
      return false;
    }
    target = chosen;
  }

  // Validate target exists before stopping any running desktop process.
  const resolvedTarget = manager.resolveSwitchTarget(target);

  const desktopWasRunning = isAntigravityDesktopRunning();
  let shouldRestartDesktop = false;
  if (desktopWasRunning) {
    shouldRestartDesktop = Boolean(options.restart);
    if (!options.restart && !options.noRestart && isInteractiveTty()) {
      shouldRestartDesktop = await confirm(
        '检测到 Antigravity Desktop 正在运行，是否先退出再切换凭证并重启（推荐，可避免旧进程回写 Keychain）？',
        true,
      );
    }
  }

  let stoppedDesktop = false;
  if (desktopWasRunning && shouldRestartDesktop) {
    console.log('正在退出 Antigravity 桌面客户端以安全写入新凭证...');
    const exited = stopAntigravityDesktop();
    stoppedDesktop = true;
    if (!exited) {
      console.log(
        style.yellow('⚠ Antigravity 桌面端进程退出超时，切换后如仍显示旧账号请手动彻底退出并重启。'),
      );
    }
  }

  let switchedResult: ReturnType<AccountManager['use']>;
  try {
    switchedResult = manager.use(resolvedTarget);
  } catch (err) {
    if (err instanceof MissingKeychainBindingError && isInteractiveTty()) {
      console.log(style.yellow(`\n⚠ ${err.message}`));
      const bindNow = await confirm(
        `是否现在引导登录 "${err.alias}" 的客户端/agy 会话并完成切换？`,
        true,
      );
      if (!bindNow) {
        if (stoppedDesktop) {
          startAntigravityDesktop();
        }
        return true;
      }
      const bound = await bindClientKeychainInteractively(manager, err.alias, err.email);
      if (!bound) {
        if (stoppedDesktop) {
          startAntigravityDesktop();
        }
        return true;
      }
      switchedResult = manager.use(err.alias);
    } else {
      throw err;
    }
  }

  const { switchedTo, autoBackedUp } = switchedResult;
  if (autoBackedUp) {
    console.log(style.yellow('⚠ 检测到当前登录态尚未保存，已自动备份为 "_auto_backup"。'));
  }
  console.log(
    `${style.green('✔')} 已切换至账号 ${style.cyan(style.bold(switchedTo.alias))}${switchedTo.email ? ` (${switchedTo.email})` : ''}。`,
  );

  if (stoppedDesktop) {
    console.log('正在重新启动 Antigravity 桌面客户端...');
    startAntigravityDesktop();
    console.log(`${style.green('✔')} Antigravity 桌面客户端已重新启动。`);
  } else if (desktopWasRunning) {
    console.log(
      style.yellow(
        '⚠ 未重启 Antigravity 桌面端：旧进程在退出或刷新 Token 时可能会把 Keychain 覆盖回旧账号，建议立即重启桌面端（或使用 --restart）。',
      ),
    );
  }

  const runningCliCount = countRunningAgyCliProcesses();
  if (runningCliCount > 0) {
    console.log(
      style.yellow(
        `⚠ 检测到 ${runningCliCount} 个运行中的 agy CLI 进程，请退出并重新启动这些 agy 会话，避免旧会话刷新 Token 时将 Keychain 覆盖回旧账号。`,
      ),
    );
  } else {
    console.log('提示: 若当前已有运行中的 agy CLI 会话，请退出并重新启动 agy 以加载新凭证。');
  }
  return true;
}

async function handleRemove(manager: AccountManager, aliasArg?: string, skipConfirm = false): Promise<boolean> {
  let alias = aliasArg;
  if (!alias) {
    if (!isInteractiveTty()) {
      throw new Error('请指定要删除的别名，例如: agys rm pro1');
    }
    const { accounts } = manager.list();
    if (accounts.length === 0) {
      console.log(style.yellow('\n暂无可删除的账号。'));
      return true;
    }
    const chosen = await selectOption(
      '选择要删除的账号快照',
      accounts.map((a) => ({
        label: a.alias,
        hint: a.email ?? '未备注邮箱',
        value: a.alias,
      })),
      0,
      'Esc/q 返回上一级',
    );
    if (!chosen) {
      return false;
    }
    alias = chosen;
  }

  if (!skipConfirm && isInteractiveTty()) {
    const ok = await confirm(`确认永久删除账号快照 ${style.bold(alias)}？`, false);
    if (!ok) {
      console.log('已取消删除。');
      return true;
    }
  }

  const removed = manager.remove(alias);
  if (!removed) {
    console.log(style.yellow(`未找到别名 "${alias}"。`));
    process.exitCode = 1;
    return true;
  }
  console.log(`${style.green('✔')} 已删除账号快照 "${alias}"。`);
  return true;
}

async function runInteractiveHome(manager: AccountManager): Promise<void> {
  while (true) {
    const { activeAlias, accounts } = manager.list();
    const activeMeta = accounts.find((a) => a.alias === activeAlias);
    const header = activeAlias
      ? `当前激活: ${style.cyan(style.bold(activeAlias))}${activeMeta?.email ? ` (${activeMeta.email})` : ''}`
      : style.yellow('当前未记录激活账号');

    console.log(`\n${style.bold('agy-account')} | ${header}`);

    const action = await selectOption<'use' | 'add' | 'save' | 'ls' | 'quota' | 'inspect' | 'rm' | 'exit'>(
      '请选择操作',
      [
        { label: '切换账号', hint: `已保存 ${accounts.length} 个账号，含实时 5h/周额度`, value: 'use' },
        { label: '添加新账号 (OAuth)', hint: '打开浏览器完成 Google OAuth 授权并保存', value: 'add' },
        { label: '保存当前账号', hint: '将当前已登录状态直接保存为别名', value: 'save' },
        { label: '查看账号与额度', hint: '列出所有账号及 5 小时/周剩余额度', value: 'ls' },
        { label: '查看模型额度明细', hint: '展开各账号所有模型分组的额度与重置时间', value: 'quota' },
        { label: '本机凭证测绘', hint: '检查 Keychain 与本地状态文件', value: 'inspect' },
        { label: '删除账号快照', hint: '移除指定本地快照', value: 'rm' },
        { label: '退出', value: 'exit' },
      ],
      0,
      'Esc/q 退出',
    );

    if (!action || action === 'exit') {
      console.log(style.cyan('已退出 agy-account。'));
      return;
    }

    let shouldPause = true;
    try {
      switch (action) {
        case 'use':
          shouldPause = await handleUse(manager);
          break;
        case 'add':
          shouldPause = await handleAdd(manager);
          break;
        case 'save':
          shouldPause = await handleSave(manager);
          break;
        case 'ls':
          await printList(manager, { withQuota: true, detail: false });
          break;
        case 'quota':
          await printList(manager, { withQuota: true, detail: true });
          break;
        case 'inspect':
          printInspect(manager);
          break;
        case 'rm':
          shouldPause = await handleRemove(manager);
          break;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`${style.red('错误:')} ${message}`);
    }

    if (shouldPause) {
      await waitForEnter();
    }
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0];

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  const paths = resolveAppPaths();
  const keychain = new MacOSKeychainAdapter();
  const manager = new AccountManager(paths, keychain);

  if (!cmd) {
    if (isInteractiveTty()) {
      await runInteractiveHome(manager);
    } else {
      printHelp();
    }
    return;
  }

  switch (cmd) {
    case 'inspect':
      printInspect(manager);
      break;

    case 'add': {
      const alias = args[1] && !args[1].startsWith('-') ? args[1] : undefined;
      const email = parseFlagValue(args, '--email');
      await handleAdd(manager, alias, email);
      break;
    }

    case 'save': {
      const alias = args[1] && !args[1].startsWith('-') ? args[1] : undefined;
      const email = parseFlagValue(args, '--email');
      await handleSave(manager, alias, email);
      break;
    }

    case 'use': {
      const target = args[1] && (!args[1].startsWith('-') || args[1] === '-') ? args[1] : undefined;
      await handleUse(manager, target, {
        restart: args.includes('--restart'),
        noRestart: args.includes('--no-restart'),
      });
      break;
    }

    case 'ls':
    case 'list':
      await printList(manager, {
        withQuota: !args.includes('--no-quota'),
        detail: args.includes('--detail') || args.includes('-d'),
      });
      break;

    case 'quota':
      await printList(manager, {
        withQuota: true,
        detail: !args.includes('--brief'),
      });
      break;

    case 'current': {
      const { activeAlias, accounts } = manager.list();
      if (!activeAlias) {
        console.log(style.yellow('当前未记录激活账号。可运行 agys inspect 检查本机状态。'));
        return;
      }
      const acc = accounts.find((a) => a.alias === activeAlias);
      console.log(`${style.cyan(style.bold(activeAlias))}${acc?.email ? ` (${acc.email})` : ''}`);
      break;
    }

    case 'rm':
    case 'remove': {
      const alias = args[1] && !args[1].startsWith('-') ? args[1] : undefined;
      const skipConfirm = args.includes('--yes') || args.includes('-y');
      await handleRemove(manager, alias, skipConfirm);
      break;
    }

    default:
      console.error(`${style.red('未知命令:')} ${cmd}`);
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`${style.red('错误:')} ${message}`);
  process.exitCode = 1;
});
