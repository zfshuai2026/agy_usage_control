/**
 * @fileoverview View 5: Team / Family Board View (`FamilyView.js`).
 * Displays live `agy-family` dual-pool shared subscription quotas, personal quota progress,
 * member leaderboard, passwordless 60s one-time web login entry, and invite join controls.
 */

import { postFamilyAction, requestFamilyBoard } from '../api/familyApi.js';
import { copyPlainTextToClipboard } from '../core/browserIO.js';
import { defineComponent } from '../core/component.js';
import { h, patchAttr, patchClasses, patchStyleVar, patchText } from '../core/domPatch.js';
import { formatTokens, formatUsd } from '../core/formatters.js';
import { i18nStore, t } from '../i18n/index.js';
import { createSvgIcon } from '../icons/SvgIcon.js';
import { fetchTelemetry } from '../store/telemetryActions.js';
import { telemetryStore } from '../store/telemetryState.js';
import { getVisibleMonitorView, showUiToast, uiStore } from '../store/uiStore.js';
import { CustomScrollbar } from '../components/ui/CustomScrollbar.js';
import { CustomSelect } from '../components/ui/CustomSelect.js';
import { InlineFeedback } from '../components/ui/InlineFeedback.js';
import { Panel } from '../components/ui/Panel.js';
import { SegmentedControl } from '../components/ui/SegmentedControl.js';

function formatFamilyCountdownShort(rawMs) {
  const ms = Number(rawMs);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const totalMin = Math.ceil(ms / 60_000);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hours < 24) return mins > 0 ? `${hours}h${mins}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return remH > 0 ? `${days}d${remH}h` : `${days}d`;
}

function getFamilyPeriodOptions() {
  return [
    { value: 'today', label: t('family.periodToday') },
    { value: 'cycle', label: t('family.periodCycle') },
    { value: '7d', label: t('family.period7d') },
    { value: '30d', label: t('family.period30d') },
  ];
}

function resolveRemainingBarTone(remainingPct) {
  if (remainingPct == null || !Number.isFinite(Number(remainingPct))) return '';
  const pct = Number(remainingPct);
  if (pct <= 15) return 'is-danger';
  if (pct <= 35) return 'is-warn';
  return 'is-ok';
}

function resolveUsedBarTone(usedPct, status = '') {
  if (status === 'over' || Number(usedPct) >= 100) return 'is-danger';
  if (status === 'warn' || Number(usedPct) >= 80) return 'is-warn';
  return 'is-ok';
}

export const FamilyView = defineComponent({
  name: 'FamilyView',
  setup({ onCleanup }) {
    let disposed = false;
    let activePeriod = 'today';
    let selectedGroupId = '';
    let latestBoardRes = null;
    let isLoading = false;
    let isSyncing = false;
    let isOpening = false;
    let isJoining = false;
    let showJoinDrawer = false;
    let needsForceJoin = false;
    let hasLoadedOnce = false;

    const statusMsgNode = h('span', { className: 'text-muted settings-feedback-text', text: '' });
    const feedback = InlineFeedback({ node: statusMsgNode, durationMs: 3600, onCleanup });

    // --- Header & Control Deck ---
    const headerTitleText = h('span', { text: t('family.title') });
    const originChipEl = h('span', { className: 'family-origin-chip', hidden: true, text: '' });
    const alertBannerText = h('span', { text: '' });
    const alertBannerEl = h(
      'div',
      { className: 'family-alert-banner', hidden: true },
      [createSvgIcon('warning', { size: 13 }), alertBannerText]
    );

    const groupSelect = CustomSelect({
      modelValue: '',
      icon: 'users',
      options: [],
      onUpdateModelValue: async (nextGroupId) => {
        if (!nextGroupId || nextGroupId === selectedGroupId) return;
        selectedGroupId = String(nextGroupId);
        try {
          if (!selectedGroupId.startsWith('host:')) {
            await postFamilyAction({ action: 'select_group', groupId: selectedGroupId });
          }
        } catch {
          // Non-fatal group preference update
        }
        await loadFamilyBoard({ refresh: true });
      },
    });
    const groupRowEl = h('div', { className: 'family-group-row', hidden: true }, [groupSelect.el]);

    const periodSwitch = SegmentedControl({
      ariaLabel: t('family.title'),
      modelValue: activePeriod,
      options: getFamilyPeriodOptions(),
      onUpdateModelValue: (nextPeriod) => {
        if (!nextPeriod || nextPeriod === activePeriod) return;
        activePeriod = nextPeriod;
        periodSwitch.setProps({ modelValue: activePeriod, options: getFamilyPeriodOptions() });
        void loadFamilyBoard({ refresh: false });
      },
    });

    const syncBtnLabel = h('span', { text: t('family.syncBtn') });
    const syncBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => triggerSync(false),
      },
      [createSvgIcon('refresh', { size: 12 }), syncBtnLabel]
    );

    const openWebBtnLabel = h('span', { text: t('family.openWebBtn') });
    const openWebBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary',
        onClick: () => triggerPasswordlessOpen(),
      },
      [createSvgIcon('external-link', { size: 12 }), openWebBtnLabel]
    );

    const toggleJoinBtnLabel = h('span', { text: t('family.joinToggleBtn') });
    const toggleJoinBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => {
          showJoinDrawer = !showJoinDrawer;
          syncJoinVisibility();
          viewScrollbar.refresh();
        },
      },
      [createSvgIcon('plus', { size: 12 }), toggleJoinBtnLabel]
    );

    const controlPanel = Panel({
      title: [createSvgIcon('users', { size: 13 }), headerTitleText, originChipEl],
      actions: statusMsgNode,
      content: [
        groupRowEl,
        h('div', { className: 'family-toolbar-row' }, [
          periodSwitch.el,
          h('div', { className: 'family-actions-row' }, [syncBtn, openWebBtn, toggleJoinBtn]),
        ]),
        alertBannerEl,
      ],
    });

    // --- Join Invite Panel ---
    const joinTitleText = h('span', { text: t('family.joinTitle') });
    const joinDescEl = h('p', { className: 'settings-action-desc', text: t('family.joinDesc') });
    const inviteInputEl = h('input', {
      type: 'text',
      className: 'family-text-input',
      placeholder: 'agyfam://join?d=...',
      spellcheck: false,
      autocomplete: 'off',
    });
    const joinSubmitLabel = h('span', { text: t('family.joinSubmitBtn') });
    const joinSubmitBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary',
        onClick: () => submitInviteJoin(),
      },
      [createSvgIcon('check', { size: 12 }), joinSubmitLabel]
    );
    const joinPanel = Panel({
      title: [createSvgIcon('plus', { size: 13 }), joinTitleText],
      content: [
        joinDescEl,
        h('div', { className: 'family-join-form' }, [
          h('div', { className: 'family-input-row' }, [inviteInputEl, joinSubmitBtn]),
        ]),
      ],
    });
    const joinWrapEl = h('div', { className: 'family-join-panel-wrap', hidden: true }, [
      joinPanel.el,
    ]);

    // --- Dual-Pool Shared Quota Panel ---
    const poolsTitleText = h('span', { text: t('family.sharedPoolsTitle') });
    const poolsTierBadge = h('span', { className: 'family-badge is-accent', hidden: true, text: '' });
    const poolsGridEl = h('div', { className: 'family-pools-grid' });
    const poolsPanel = Panel({
      title: [createSvgIcon('layers', { size: 13 }), poolsTitleText, poolsTierBadge],
      content: [poolsGridEl],
    });
    const poolsWrapEl = h('div', { className: 'family-join-panel-wrap', hidden: true }, [
      poolsPanel.el,
    ]);

    // --- Personal Quota Card ---
    const meTitleText = h('span', { text: t('family.myQuotaTitle') });
    const meAcctBadge = h('span', { className: 'family-badge', hidden: true, text: '' });
    const meShareLabel = h('span', { className: 'cell-label', text: t('family.myAllocated') });
    const meShareVal = h('strong', { className: 'cell-value', text: '—' });
    const meUsedLabel = h('span', { className: 'cell-label', text: t('family.myUsed') });
    const meUsedVal = h('strong', { className: 'cell-value', text: '—' });
    const meRemLabel = h('span', { className: 'cell-label', text: t('family.myRemaining') });
    const meRemVal = h('strong', { className: 'cell-value', text: '—' });
    const meLockLabel = h('span', { className: 'cell-label', text: t('family.myStatus') });
    const meLockVal = h('strong', { className: 'cell-value', text: '—' });
    const meBarFill = h('div', { className: 'family-bar-fill is-ok' });
    const meProgressMetaLeft = h('span', { text: '' });
    const meProgressMetaRight = h('span', { text: '' });

    const mePanel = Panel({
      title: [createSvgIcon('shield', { size: 13 }), meTitleText, meAcctBadge],
      content: [
        h('div', { className: 'dual-grid' }, [
          h('div', { className: 'matrix-cell' }, [meShareLabel, meShareVal]),
          h('div', { className: 'matrix-cell' }, [meUsedLabel, meUsedVal]),
          h('div', { className: 'matrix-cell' }, [meRemLabel, meRemVal]),
          h('div', { className: 'matrix-cell' }, [meLockLabel, meLockVal]),
        ]),
        h('div', { className: 'family-me-progress-wrap' }, [
          h('div', { className: 'family-me-progress-head' }, [
            meProgressMetaLeft,
            meProgressMetaRight,
          ]),
          h('div', { className: 'family-bar-track' }, [meBarFill]),
        ]),
      ],
    });
    const meWrapEl = h('div', { className: 'family-join-panel-wrap', hidden: true }, [mePanel.el]);

    // --- Leaderboard Panel ---
    const membersTitleText = h('span', { text: t('family.membersTitle') });
    const membersSummaryMeta = h('span', { className: 'text-muted', text: '' });
    const membersListEl = h('div', { className: 'family-members-list' });
    const emptyHintEl = h('p', {
      className: 'settings-action-desc family-empty-hint',
      hidden: false,
      text: t('family.emptyHint'),
    });
    const summaryFootLeft = h('span', { text: '' });
    const summaryFootRight = h('span', { text: '' });
    const membersPanel = Panel({
      title: [createSvgIcon('chart-bar', { size: 13 }), membersTitleText],
      actions: membersSummaryMeta,
      content: [
        emptyHintEl,
        membersListEl,
        h('div', { className: 'family-summary-foot' }, [summaryFootLeft, summaryFootRight]),
      ],
    });

    const stackEl = h('div', { className: 'family-view-stack' }, [
      controlPanel.el,
      joinWrapEl,
      poolsWrapEl,
      meWrapEl,
      membersPanel.el,
    ]);

    const viewScrollbar = CustomScrollbar({
      contentEl: stackEl,
      className: 'view-pane',
    });

    function syncJoinVisibility() {
      const configured = Boolean(latestBoardRes?.configured);
      const shouldShow = !configured || showJoinDrawer;
      patchAttr(joinWrapEl, 'hidden', !shouldShow);
      patchText(
        joinSubmitLabel,
        needsForceJoin ? t('family.joinForceBtn') : t('family.joinSubmitBtn')
      );
    }

    function buildPoolCardNode(poolName, poolData) {
      const p5h = poolData?.fiveHourPct;
      const pWk = poolData?.weeklyPct;
      const cd5h = formatFamilyCountdownShort(poolData?.fiveHourResetInMs);
      const cdWk = formatFamilyCountdownShort(poolData?.weeklyResetInMs);

      const fill5h = h('div', {
        className: `family-bar-fill ${resolveRemainingBarTone(p5h)}`,
      });
      patchStyleVar(fill5h, '--fam-bar-pct', `${p5h != null ? Math.max(0, Math.min(100, p5h)) : 0}%`);

      const fillWk = h('div', {
        className: `family-bar-fill ${resolveRemainingBarTone(pWk)}`,
      });
      patchStyleVar(fillWk, '--fam-bar-pct', `${pWk != null ? Math.max(0, Math.min(100, pWk)) : 0}%`);

      return h('div', { className: 'family-pool-card' }, [
        h('div', { className: 'family-pool-head' }, [h('span', { text: poolName })]),
        h('div', { className: 'family-pool-win-row' }, [
          h('div', { className: 'family-pool-win-meta' }, [
            h('span', { text: `5h${cd5h ? ` (${cd5h})` : ''}` }),
            h('strong', { text: p5h != null ? `${Math.round(p5h * 10) / 10}%` : '—' }),
          ]),
          h('div', { className: 'family-bar-track' }, [fill5h]),
        ]),
        h('div', { className: 'family-pool-win-row' }, [
          h('div', { className: 'family-pool-win-meta' }, [
            h('span', { text: `${t('fmt.weekTag')}${cdWk ? ` (${cdWk})` : ''}` }),
            h('strong', { text: pWk != null ? `${Math.round(pWk * 10) / 10}%` : '—' }),
          ]),
          h('div', { className: 'family-bar-track' }, [fillWk]),
        ]),
      ]);
    }

    function buildMemberRowNode(m) {
      const qPct = m.quotaPct != null ? Math.round(m.quotaPct * 10) / 10 : 100;
      const qUsed =
        m.quotaUsedPct != null
          ? Math.round(m.quotaUsedPct * 10) / 10
          : qPct > 0 && m.sharePct != null
            ? Math.round((m.sharePct / qPct) * 1000) / 10
            : 0;
      const barTone = resolveUsedBarTone(qUsed, m.quotaStatus);
      const dotCls =
        m.quotaStatus === 'over'
          ? 'family-status-dot is-over'
          : m.quotaStatus === 'warn'
            ? 'family-status-dot is-warn'
            : m.online
              ? 'family-status-dot is-online'
              : 'family-status-dot';

      const badges = [];
      if (m.role === 'manager') {
        badges.push(h('span', { className: 'family-badge is-accent', text: t('family.roleManager') }));
      }
      if (m.isMe) {
        badges.push(h('span', { className: 'family-badge is-accent', text: t('family.badgeMe') }));
      }
      if (m.accountStatus === 'verified') {
        badges.push(h('span', { className: 'family-badge is-ok', text: t('family.acctVerified') }));
      } else if (m.accountStatus === 'mismatch') {
        badges.push(h('span', { className: 'family-badge is-warn', text: t('family.acctMismatch') }));
      }
      if (m.lock?.locked) {
        const poolLock =
          Array.isArray(m.lock.lockedPools) && m.lock.lockedPools.length === 1
            ? m.lock.lockedPools[0] === 'thirdParty'
              ? 'Claude'
              : 'Gemini'
            : '';
        badges.push(
          h('span', {
            className: 'family-badge is-danger',
            text: poolLock ? `${t('family.statusLocked')} (${poolLock})` : t('family.statusLocked'),
          })
        );
      }

      const gSub = m.subscriptionUsage?.gemini;
      const cSub = m.subscriptionUsage?.thirdParty;
      const splitShareText =
        gSub?.quotaPct != null && cSub?.quotaPct != null && gSub.quotaPct !== cSub.quotaPct
          ? `G ${gSub.quotaPct}% · C ${cSub.quotaPct}%`
          : `${t('family.sharePrefix')} ${qPct}%`;

      const rowBarFill = h('div', { className: `family-bar-fill ${barTone}` });
      patchStyleVar(rowBarFill, '--fam-bar-pct', `${Math.max(0, Math.min(100, qUsed))}%`);

      const usdVal =
        activePeriod === 'cycle'
          ? m.cycleUsedUsd ?? m.weeklyUsedUsd ?? m.dailyUsedUsd
          : activePeriod === '7d' || activePeriod === '30d'
            ? m.weeklyUsedUsd ?? m.dailyUsedUsd
            : m.dailyUsedUsd;

      return h('div', { className: m.isMe ? 'family-member-row is-me' : 'family-member-row' }, [
        h('div', { className: 'family-member-top' }, [
          h('div', { className: 'family-member-ident' }, [
            h('span', { className: dotCls }),
            h('span', { className: 'family-member-name', text: m.name }),
            ...badges,
          ]),
          h('span', {
            className: 'text-secondary',
            text:
              m.quotaStatus === 'pending'
                ? t('capsule.teamPending')
                : `${qUsed}% (${splitShareText})`,
          }),
        ]),
        h('div', { className: 'family-bar-track' }, [rowBarFill]),
        h('div', { className: 'family-member-stats' }, [
          h('span', {
            text: `${t('family.poolShare')} ${m.sharePct != null ? `${Math.round(m.sharePct * 10) / 10}%` : '0%'}`,
          }),
          h('span', {
            text: `${formatTokens(m.usedTokens || 0)} tok · ${Number(m.steps || 0)} ${t('family.stepsUnit')}${usdVal != null ? ` · ${formatUsd(usdVal)}` : ''}`,
          }),
        ]),
      ]);
    }

    function renderBoardState(res) {
      latestBoardRes = res;
      const configured = Boolean(res?.configured);
      const board = res?.board || null;
      const localSum = res?.localSummary || telemetryStore.getState().telemetry?.familyQuota || null;

      const boardTitle =
        board?.boardTitle || localSum?.boardTitle || t('family.title');
      patchText(headerTitleText, boardTitle);

      const originStr = res?.boardOrigin || localSum?.boardOrigin || '';
      patchAttr(originChipEl, 'hidden', !originStr);
      patchText(originChipEl, originStr.replace(/^https?:\/\//i, ''));

      const groups = Array.isArray(res?.groups) ? res.groups : [];
      if (res?.activeGroupId) {
        selectedGroupId = res.activeGroupId;
      }
      patchAttr(groupRowEl, 'hidden', groups.length <= 1);
      if (groups.length > 1) {
        groupSelect.setProps({
          modelValue: selectedGroupId,
          options: groups.map((g) => ({
            value: g.id,
            label: g.boardTitle || g.boardOrigin || g.id,
            subLabel: g.memberName ? `${g.memberName} · ${g.boardOrigin}` : g.boardOrigin,
          })),
        });
      }

      patchAttr(syncBtn, 'disabled', !configured || isSyncing);
      patchAttr(openWebBtn, 'disabled', !configured || isOpening);

      const errMsg = res?.boardError || res?.lastSyncError || '';
      patchAttr(alertBannerEl, 'hidden', !errMsg);
      patchClasses(alertBannerEl, { 'is-danger': Boolean(res?.boardError) });
      patchText(alertBannerText, errMsg);

      syncJoinVisibility();

      // Render Dual Pools
      const mq = board?.masterSubscriptionQuota;
      const showPools = Boolean(configured && mq?.configured);
      patchAttr(poolsWrapEl, 'hidden', !showPools);
      if (showPools) {
        patchAttr(poolsTierBadge, 'hidden', !mq.planTier);
        patchText(poolsTierBadge, mq.planTier || '');
        while (poolsGridEl.firstChild) poolsGridEl.removeChild(poolsGridEl.firstChild);
        poolsGridEl.appendChild(buildPoolCardNode('Gemini', mq.gemini || {}));
        poolsGridEl.appendChild(buildPoolCardNode('Claude & GPT', mq.thirdParty || {}));
      }

      // Render Personal Quota Card
      const me = board?.me || (localSum?.hasMembership ? localSum : null);
      patchAttr(meWrapEl, 'hidden', !me);
      if (me) {
        const qPct = me.quotaPct != null ? Math.round(Number(me.quotaPct) * 10) / 10 : null;
        const qUsed = me.quotaUsedPct != null ? Math.round(Number(me.quotaUsedPct) * 10) / 10 : null;
        const remPct =
          qPct !== null && qPct <= 0
            ? 0
            : qUsed !== null
              ? Math.max(0, Math.min(100, Math.round(100 - qUsed)))
              : localSum?.remainingPct ?? null;
        const isLocked = Boolean(me.lock ? me.lock.locked : me.locked);

        patchText(meShareVal, qPct !== null ? `${qPct}%` : '—');
        patchText(meUsedVal, qUsed !== null ? `${qUsed}%` : '—');
        patchText(meRemVal, remPct !== null ? `${remPct}%` : '—');
        patchText(
          meLockVal,
          isLocked
            ? t('family.statusLocked')
            : me.quotaStatus === 'over'
              ? t('family.statusOver')
              : me.quotaStatus === 'warn'
                ? t('family.statusWarn')
                : t('family.statusNormal')
        );

        const acctSt = me.accountStatus || '';
        patchAttr(meAcctBadge, 'hidden', !acctSt);
        patchClasses(meAcctBadge, {
          'is-ok': acctSt === 'verified',
          'is-warn': acctSt === 'mismatch',
        });
        patchText(
          meAcctBadge,
          acctSt === 'verified'
            ? t('family.acctVerified')
            : acctSt === 'mismatch'
              ? t('family.acctMismatch')
              : acctSt
        );

        const barUsed = qUsed !== null ? Math.max(0, Math.min(100, qUsed)) : 0;
        const barTone = resolveUsedBarTone(barUsed, me.quotaStatus);
        patchClasses(meBarFill, {
          'is-ok': barTone === 'is-ok',
          'is-warn': barTone === 'is-warn',
          'is-danger': barTone === 'is-danger',
        });
        patchStyleVar(meBarFill, '--fam-bar-pct', `${barUsed}%`);

        const limPool = me.limitingQuotaPool || me.limitingPool || '';
        const poolName = limPool === 'thirdParty' ? 'Claude' : limPool === 'gemini' ? 'Gemini' : '';
        patchText(
          meProgressMetaLeft,
          poolName ? `${t('family.limitingPool')}: ${poolName}` : t('family.myQuotaTitle')
        );
        patchText(
          meProgressMetaRight,
          me.poolUsedPct != null ? `${t('family.poolConsumed')} ${me.poolUsedPct}%` : ''
        );
      }

      // Render Members Leaderboard
      const members = Array.isArray(board?.members) ? board.members : [];
      patchAttr(emptyHintEl, 'hidden', configured && members.length > 0);
      if (configured && members.length === 0 && !isLoading) {
        patchText(emptyHintEl, res?.boardError ? res.boardError : t('family.noMembersHint'));
      } else if (!configured) {
        patchText(emptyHintEl, t('family.emptyHint'));
      }

      while (membersListEl.firstChild) membersListEl.removeChild(membersListEl.firstChild);
      for (const member of members) {
        membersListEl.appendChild(buildMemberRowNode(member));
      }

      const sum = board?.summary;
      patchText(
        membersSummaryMeta,
        sum ? `${sum.onlineCount}/${sum.memberCount} ${t('family.onlineUnit')}` : ''
      );
      patchText(
        summaryFootLeft,
        sum
          ? `${t('family.totalTokensLabel')}: ${formatTokens(sum.totalTokens || 0)} · ${sum.totalSteps || 0} ${t('family.stepsUnit')}`
          : ''
      );
      patchText(
        summaryFootRight,
        sum ? `${t('family.refCostLabel')}: ${formatUsd(sum.totalUsd || 0)}` : ''
      );

      viewScrollbar.refresh();
    }

    async function loadFamilyBoard({ refresh = false } = {}) {
      if (isLoading || disposed) return;
      isLoading = true;
      if (!hasLoadedOnce) {
        feedback.show(t('quota.loading'), 0);
      }
      try {
        const res = await requestFamilyBoard({
          period: activePeriod,
          groupId: selectedGroupId,
          refresh,
        });
        if (disposed) return;
        hasLoadedOnce = true;
        feedback.clear();
        renderBoardState(res);
      } catch (err) {
        if (disposed) return;
        feedback.show(err?.message || t('family.loadFailed'), 4000);
      } finally {
        isLoading = false;
      }
    }

    async function triggerSync(fullSync = false) {
      if (isSyncing || disposed) return;
      isSyncing = true;
      patchAttr(syncBtn, 'disabled', true);
      patchText(syncBtnLabel, t('settings.gen.syncingBtn'));
      feedback.show(t('family.syncingMsg'), 0);
      try {
        const res = await postFamilyAction({
          action: 'sync',
          groupId: selectedGroupId,
          fullSync,
        });
        if (disposed) return;
        if (res?.ok) {
          feedback.show(t('family.syncOkMsg'), 2600);
        } else {
          feedback.show(res?.error || t('family.syncFailedMsg'), 4200);
        }
        await loadFamilyBoard({ refresh: true });
        void fetchTelemetry({ force: false });
      } catch (err) {
        if (!disposed) {
          feedback.show(err?.message || t('family.syncFailedMsg'), 4200);
        }
      } finally {
        isSyncing = false;
        if (!disposed) {
          patchAttr(syncBtn, 'disabled', !latestBoardRes?.configured);
          patchText(syncBtnLabel, t('family.syncBtn'));
        }
      }
    }

    async function triggerPasswordlessOpen() {
      if (isOpening || disposed) return;
      isOpening = true;
      patchAttr(openWebBtn, 'disabled', true);
      feedback.show(t('family.openingMsg'), 0);
      try {
        const res = await postFamilyAction({
          action: 'open',
          groupId: selectedGroupId,
        });
        if (disposed) return;
        if (res?.ok && res.enterUrl) {
          if (!res.opened) {
            const copied = await copyPlainTextToClipboard(res.enterUrl);
            showUiToast({
              message: copied ? t('family.ticketCopiedMsg') : t('family.ticketReadyMsg'),
              tone: 'info',
            });
          } else {
            feedback.show(t('family.openedMsg'), 2600);
          }
        } else {
          feedback.show(res?.error || t('family.openFailedMsg'), 4200);
        }
      } catch (err) {
        if (!disposed) {
          feedback.show(err?.message || t('family.openFailedMsg'), 4200);
        }
      } finally {
        isOpening = false;
        if (!disposed) {
          patchAttr(openWebBtn, 'disabled', !latestBoardRes?.configured);
        }
      }
    }

    async function submitInviteJoin() {
      const invite = String(inviteInputEl.value || '').trim();
      if (!invite || isJoining || disposed) return;
      isJoining = true;
      patchAttr(joinSubmitBtn, 'disabled', true);
      feedback.show(t('family.joiningMsg'), 0);
      try {
        const res = await postFamilyAction({
          action: 'join',
          invite,
          force: needsForceJoin,
        });
        if (disposed) return;
        if (res?.ok) {
          inviteInputEl.value = '';
          needsForceJoin = false;
          showJoinDrawer = false;
          selectedGroupId = res.joined?.id || '';
          feedback.show(t('family.joinOkMsg'), 3000);
          await loadFamilyBoard({ refresh: true });
          void fetchTelemetry({ force: false });
        } else if (res?.conflict) {
          needsForceJoin = true;
          syncJoinVisibility();
          feedback.show(res.error || t('family.joinConflictMsg'), 6000);
        } else {
          feedback.show(res?.error || t('family.joinFailedMsg'), 4500);
        }
      } catch (err) {
        if (!disposed) {
          feedback.show(err?.message || t('family.joinFailedMsg'), 4500);
        }
      } finally {
        isJoining = false;
        if (!disposed) {
          patchAttr(joinSubmitBtn, 'disabled', false);
        }
      }
    }

    function refreshLabels() {
      periodSwitch.setProps({
        ariaLabel: t('family.title'),
        modelValue: activePeriod,
        options: getFamilyPeriodOptions(),
      });
      if (!isSyncing) patchText(syncBtnLabel, t('family.syncBtn'));
      patchText(openWebBtnLabel, t('family.openWebBtn'));
      patchText(toggleJoinBtnLabel, t('family.joinToggleBtn'));
      patchText(joinTitleText, t('family.joinTitle'));
      patchText(joinDescEl, t('family.joinDesc'));
      patchText(poolsTitleText, t('family.sharedPoolsTitle'));
      patchText(meTitleText, t('family.myQuotaTitle'));
      patchText(meShareLabel, t('family.myAllocated'));
      patchText(meUsedLabel, t('family.myUsed'));
      patchText(meRemLabel, t('family.myRemaining'));
      patchText(meLockLabel, t('family.myStatus'));
      patchText(membersTitleText, t('family.membersTitle'));
      if (latestBoardRes) {
        renderBoardState(latestBoardRes);
      } else {
        patchText(headerTitleText, t('family.title'));
        patchText(emptyHintEl, t('family.emptyHint'));
        syncJoinVisibility();
      }
    }

    const unsubUi = uiStore.subscribe(
      (st) => ({ view: st.activeView, vis: st.monitorVisible }),
      ({ view, vis }) => {
        if (vis && view === 'family') {
          void loadFamilyBoard({ refresh: false });
        }
      }
    );

    const unsubI18n = i18nStore.subscribe(
      (st) => st.locale,
      () => refreshLabels()
    );

    if (getVisibleMonitorView() === 'family') {
      void loadFamilyBoard({ refresh: false });
    } else {
      syncJoinVisibility();
    }

    onCleanup(() => {
      disposed = true;
      unsubUi();
      unsubI18n();
      groupSelect.destroy();
      periodSwitch.destroy();
      viewScrollbar.destroy();
    });

    return {
      el: viewScrollbar.el,
      refs: {
        viewScrollbar,
        loadFamilyBoard,
        refreshLabels,
      },
    };
  },
});
