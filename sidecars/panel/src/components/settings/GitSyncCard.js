/**
 * @fileoverview GitHub Silent Material Sync visual configuration & conflict card (`GitSyncCard.js`).
 * Mounted inside `SettingsGeneralTab` so users can configure repository, branch, auth mode (PAT/gh/SSH),
 * `pull-only` / `bi-directional` directory mappings, trigger manual sync/test, and resolve backup branches.
 */

import { postGitSyncAction, requestGitSyncState } from '../../api/gitSyncApi.js';
import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { fetchTelemetry } from '../../store/telemetryActions.js';
import { CustomSelect } from '../ui/CustomSelect.js';
import { InlineFeedback } from '../ui/InlineFeedback.js';
import { Panel } from '../ui/Panel.js';
import { SegmentedControl } from '../ui/SegmentedControl.js';
import { ToggleSwitch } from '../ui/ToggleSwitch.js';
import { SettingRow } from './SettingRow.js';

const DEFAULT_GITHUB_BACKUP_URL = 'https://github.com/zfshuai2026/teamdata_backup.git';

function getProviderOptions() {
  return [
    { value: 'github', label: t('gitsync.providerGithub') },
    { value: 'gitlab', label: t('gitsync.providerGitlab') },
  ];
}

function getAuthModeOptions() {
  return [
    { value: 'token', label: t('gitsync.authToken') },
    { value: 'gh', label: t('gitsync.authGh') },
    { value: 'ssh', label: t('gitsync.authSsh') },
  ];
}

function getMappingModeOptions() {
  return [
    { value: 'pull-only', label: t('gitsync.modePullOnly') },
    { value: 'bi-directional', label: t('gitsync.modeBiDir') },
  ];
}

export const GitSyncCard = defineComponent({
  name: 'GitSyncCard',
  setup({ onCleanup }) {
    let disposed = false;
    let loaded = false;
    let busy = false;
    let hasSavedGithubToken = false;
    let hasSavedGitlabToken = false;
    let draftEnabled = false;
    let draftProvider = 'github';
    let draftGithubRepoUrl = DEFAULT_GITHUB_BACKUP_URL;
    let draftGitlabRepoUrl = '';
    let draftTlsVerify = true;
    let draftAuthMode = 'token';
    let draftMatchMode = 'all-projects';
    let draftIgnoreBuildDirs = ['Debug', 'Release'];
    let currentOwnerPrefix = '<成员/主机名>';
    let advancedOpen = false;
    let draftMappings = [];
    let latestStatus = null;
    const rowDestroyers = [];

    const msgNode = h('span', { className: 'text-muted settings-feedback-text', text: '' });
    const feedback = InlineFeedback({ node: msgNode, durationMs: 3600, onCleanup });

    const titleText = h('span', { text: t('gitsync.title') });
    const stateBadge = h('span', { className: 'family-badge', text: t('gitsync.statusDisabled') });

    const conflictText = h('span', { text: '' });
    const ackConflictBtnText = h('span', { text: t('gitsync.ackConflictBtn') });
    const ackConflictBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: async () => {
          if (busy || disposed) return;
          busy = true;
          patchAttr(ackConflictBtn, 'disabled', true);
          try {
            const res = await postGitSyncAction({ action: 'ack_conflict' });
            if (disposed) return;
            if (res?.status) renderStatus(res.status);
            void fetchTelemetry({ force: false });
          } catch (err) {
            if (!disposed) feedback.show(err?.message || t('gitsync.actionFailedMsg'), 4000);
          } finally {
            busy = false;
            if (!disposed) patchAttr(ackConflictBtn, 'disabled', false);
          }
        },
      },
      [createSvgIcon('check', { size: 11 }), ackConflictBtnText]
    );
    const conflictBanner = h(
      'div',
      { className: 'family-alert-banner is-danger', hidden: true },
      [createSvgIcon('warning', { size: 13 }), conflictText, ackConflictBtn]
    );

    const enableLabelEl = h('span', { className: 'form-label', text: t('gitsync.enableLabel') });
    const enableDescEl = h('span', {
      className: 'settings-action-desc',
      text: t('gitsync.enableDesc', { prefix: currentOwnerPrefix }),
    });
    const enableToggle = ToggleSwitch({
      modelValue: false,
      ariaLabel: t('gitsync.enableLabel'),
      onUpdateModelValue: (val) => {
        draftEnabled = Boolean(val);
        enableToggle.setProps({ modelValue: draftEnabled });
      },
    });

    const providerLabelEl = h('span', {
      className: 'form-label',
      text: t('gitsync.providerLabel'),
    });
    const providerSwitch = SegmentedControl({
      ariaLabel: t('gitsync.providerLabel'),
      modelValue: 'github',
      options: getProviderOptions(),
      onUpdateModelValue: (nextProv) => {
        if (draftProvider === 'github') {
          draftGithubRepoUrl = String(repoInput.value || '').trim() || DEFAULT_GITHUB_BACKUP_URL;
        } else {
          draftGitlabRepoUrl = String(gitlabRepoInput.value || '').trim();
        }
        draftProvider = nextProv === 'gitlab' ? 'gitlab' : 'github';
        providerSwitch.setValue(draftProvider);
        syncProviderVisibility();
      },
    });

    const gitlabRepoLabelEl = h('span', {
      className: 'form-label',
      text: t('gitsync.gitlabRepoLabel'),
    });
    const gitlabRepoInput = h('input', {
      type: 'text',
      className: 'family-text-input',
      value: '',
      placeholder: t('gitsync.gitlabRepoPlaceholder'),
      spellcheck: false,
      autocomplete: 'off',
      onInput: (e) => {
        draftGitlabRepoUrl = String(e?.target?.value || '').trim();
      },
    });

    const gitlabTokenLabelEl = h('span', {
      className: 'form-label',
      text: t('gitsync.gitlabTokenLabel'),
    });
    const gitlabTokenInput = h('input', {
      type: 'password',
      className: 'family-text-input',
      placeholder: t('gitsync.gitlabTokenEmptyHint'),
      autocomplete: 'off',
      spellcheck: false,
    });

    const gitlabSelfSignedLabelEl = h('span', {
      className: 'form-label',
      text: t('gitsync.gitlabSelfSignedLabel'),
    });
    const gitlabSelfSignedBtnText = h('span', { text: t('gitsync.gitlabSelfSignedOff') });
    const gitlabSelfSignedBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => {
          draftTlsVerify = !draftTlsVerify;
          syncSelfSignedButton();
        },
      },
      [createSvgIcon('lock', { size: 11 }), gitlabSelfSignedBtnText]
    );

    const gitlabSectionEl = h('div', { className: 'gitsync-gitlab-section', hidden: true }, [
      SettingRow({
        label: gitlabRepoLabelEl,
        control: gitlabRepoInput,
        inline: true,
        wrapNarrow: true,
      }).el,
      SettingRow({
        label: gitlabTokenLabelEl,
        control: gitlabTokenInput,
        inline: true,
        wrapNarrow: true,
      }).el,
      SettingRow({
        label: gitlabSelfSignedLabelEl,
        control: gitlabSelfSignedBtn,
        inline: true,
      }).el,
    ]);

    const workspaceRootLabelEl = h('span', {
      className: 'form-label',
      text: t('gitsync.workspaceRootLabel'),
    });
    const workspaceRootInput = h('input', {
      type: 'text',
      className: 'family-text-input',
      value: '~/TeamProjects',
      placeholder: t('gitsync.workspaceRootPlaceholder'),
      spellcheck: false,
      autocomplete: 'off',
    });

    const repoLabelEl = h('span', { className: 'form-label', text: t('gitsync.repoLabel') });
    const repoInput = h('input', {
      type: 'text',
      className: 'family-text-input',
      value: 'https://github.com/zfshuai2026/teamdata_backup.git',
      placeholder: 'https://github.com/zfshuai2026/teamdata_backup.git',
      spellcheck: false,
      autocomplete: 'off',
    });

    const branchLabelEl = h('span', { className: 'form-label', text: t('gitsync.branchLabel') });
    const branchInput = h('input', {
      type: 'text',
      className: 'family-text-input',
      value: 'main',
      placeholder: 'main',
      spellcheck: false,
    });

    const pollLabelEl = h('span', { className: 'form-label', text: t('gitsync.pollLabel') });
    const pollInput = h('input', {
      type: 'number',
      className: 'family-text-input',
      value: '300',
      min: '30',
      max: '86400',
    });

    const authLabelEl = h('span', { className: 'form-label', text: t('gitsync.authLabel') });
    const authSelect = CustomSelect({
      modelValue: 'token',
      icon: 'lock',
      options: getAuthModeOptions(),
      onUpdateModelValue: (val) => {
        draftAuthMode = String(val || 'token');
        authSelect.setValue(draftAuthMode);
        syncTokenRowVisibility();
      },
    });

    const tokenLabelEl = h('span', { className: 'form-label', text: t('gitsync.tokenLabel') });
    const tokenInput = h('input', {
      type: 'password',
      className: 'family-text-input',
      placeholder: t('gitsync.tokenEmptyHint'),
      autocomplete: 'off',
      spellcheck: false,
    });
    const tokenRow = SettingRow({
      label: tokenLabelEl,
      control: tokenInput,
      inline: true,
      wrapNarrow: true,
    });

    const mappingsTitleEl = h('span', {
      className: 'form-label',
      text: t('gitsync.mappingsTitle'),
    });
    const addRuleBtnText = h('span', { text: t('gitsync.addRuleBtn') });
    const addRuleBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => {
          draftMappings.push({
            id: `rule-${Date.now().toString(36)}`,
            enabled: true,
            mode: 'pull-only',
            repoSubdir: '',
            localPath: '',
          });
          rebuildMappingRows();
        },
      },
      [createSvgIcon('plus', { size: 11 }), addRuleBtnText]
    );
    const mappingsListEl = h('div', { className: 'family-members-list' });

    const saveBtnText = h('span', { text: t('gitsync.saveBtn') });
    const saveBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary',
        onClick: () => saveConfig(),
      },
      [createSvgIcon('check', { size: 12 }), saveBtnText]
    );

    const testBtnText = h('span', { text: t('gitsync.testBtn') });
    const testBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => testConnection(),
      },
      [createSvgIcon('globe', { size: 12 }), testBtnText]
    );

    const syncNowBtnText = h('span', { text: t('gitsync.syncNowBtn') });
    const syncNowBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => syncNow(),
      },
      [createSvgIcon('refresh', { size: 12 }), syncNowBtnText]
    );

    const advancedBtnText = h('span', { text: t('gitsync.advancedShowBtn') });
    const advancedDrawer = h(
      'div',
      { className: 'gitsync-advanced-drawer', hidden: true },
      [
        SettingRow({
          label: repoLabelEl,
          control: repoInput,
          inline: true,
          wrapNarrow: true,
        }).el,
        h('div', { className: 'dual-grid' }, [
          SettingRow({ label: branchLabelEl, control: branchInput, inline: true }).el,
          SettingRow({ label: pollLabelEl, control: pollInput, inline: true }).el,
        ]),
        SettingRow({
          label: authLabelEl,
          control: authSelect.el,
          inline: true,
          wrapNarrow: true,
        }).el,
        tokenRow.el,
        h('div', { className: 'family-toolbar-row' }, [mappingsTitleEl, addRuleBtn]),
        mappingsListEl,
      ]
    );
    const advancedBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        onClick: () => {
          advancedOpen = !advancedOpen;
          patchAttr(advancedDrawer, 'hidden', !advancedOpen);
          patchText(
            advancedBtnText,
            advancedOpen ? t('gitsync.advancedHideBtn') : t('gitsync.advancedShowBtn')
          );
        },
      },
      [createSvgIcon('sliders', { size: 12 }), advancedBtnText]
    );

    const githubRepoRowEl = advancedDrawer.children[0];

    const cardPanel = Panel({
      title: [createSvgIcon('git-branch', { size: 13 }), titleText, stateBadge],
      actions: msgNode,
      content: [
        conflictBanner,
        SettingRow({
          label: enableLabelEl,
          subtitle: enableDescEl,
          control: enableToggle.el,
          inline: true,
        }).el,
        SettingRow({
          label: providerLabelEl,
          control: providerSwitch.el,
          inline: true,
          wrapNarrow: true,
        }).el,
        gitlabSectionEl,
        SettingRow({
          label: workspaceRootLabelEl,
          control: workspaceRootInput,
          inline: true,
          wrapNarrow: true,
        }).el,
        h('div', { className: 'cloud-actions-row' }, [saveBtn, testBtn, syncNowBtn, advancedBtn]),
        advancedDrawer,
      ],
    });

    function syncSelfSignedButton() {
      patchText(
        gitlabSelfSignedBtnText,
        draftTlsVerify ? t('gitsync.gitlabSelfSignedOff') : t('gitsync.gitlabSelfSignedOn')
      );
      patchClasses(gitlabSelfSignedBtn, {
        'btn-primary': !draftTlsVerify,
        'btn-secondary': draftTlsVerify,
      });
    }

    function syncTokenRowVisibility() {
      patchAttr(tokenRow.el, 'hidden', draftAuthMode !== 'token' || draftProvider === 'gitlab');
      patchAttr(
        tokenInput,
        'placeholder',
        hasSavedGithubToken ? t('gitsync.tokenSavedHint') : t('gitsync.tokenEmptyHint')
      );
      patchAttr(
        gitlabTokenInput,
        'placeholder',
        hasSavedGitlabToken ? t('gitsync.gitlabTokenSavedHint') : t('gitsync.gitlabTokenEmptyHint')
      );
    }

    function syncProviderVisibility() {
      const isGitlab = draftProvider === 'gitlab';
      patchAttr(gitlabSectionEl, 'hidden', !isGitlab);
      patchAttr(githubRepoRowEl, 'hidden', isGitlab);
      syncSelfSignedButton();
      syncTokenRowVisibility();
    }

    function clearMappingRowDestroyers() {
      while (rowDestroyers.length > 0) {
        const fn = rowDestroyers.pop();
        try {
          fn();
        } catch {}
      }
    }

    function rebuildMappingRows() {
      clearMappingRowDestroyers();
      while (mappingsListEl.firstChild) mappingsListEl.removeChild(mappingsListEl.firstChild);

      draftMappings.forEach((rule, idx) => {
        const ruleToggle = ToggleSwitch({
          modelValue: Boolean(rule.enabled),
          ariaLabel: rule.id,
          onUpdateModelValue: (val) => {
            rule.enabled = Boolean(val);
            ruleToggle.setProps({ modelValue: rule.enabled });
          },
        });
        const modeSelect = CustomSelect({
          modelValue: rule.mode || 'pull-only',
          options: getMappingModeOptions(),
          onUpdateModelValue: (val) => {
            rule.mode = val === 'bi-directional' ? 'bi-directional' : 'pull-only';
            modeSelect.setValue(rule.mode);
          },
        });
        rowDestroyers.push(() => {
          ruleToggle.destroy();
          modeSelect.destroy();
        });

        const subdirInput = h('input', {
          type: 'text',
          className: 'family-text-input',
          value: rule.repoSubdir || '',
          placeholder: t('gitsync.repoSubdirPlaceholder'),
          spellcheck: false,
          onInput: (e) => {
            rule.repoSubdir = String(e?.target?.value || '');
          },
        });
        const localInput = h('input', {
          type: 'text',
          className: 'family-text-input',
          value: rule.localPath || '',
          placeholder: t('gitsync.localPathPlaceholder'),
          spellcheck: false,
          onInput: (e) => {
            rule.localPath = String(e?.target?.value || '');
          },
        });

        const ruleStatus = latestStatus?.rules?.[rule.id];
        const stBadgeText =
          ruleStatus?.status === 'conflict'
            ? `${t('gitsync.statusConflict')}: ${ruleStatus.conflictBranch || ''}`
            : ruleStatus?.status === 'synced'
              ? `${t('gitsync.statusSynced')} ${ruleStatus.lastSha ? ruleStatus.lastSha.slice(0, 7) : ''}`
              : '';
        const ruleBadge = h('span', {
          className:
            ruleStatus?.status === 'conflict'
              ? 'family-badge is-danger'
              : 'family-badge is-ok',
          hidden: !stBadgeText,
          text: stBadgeText,
        });

        const delBtn = h(
          'button',
          {
            type: 'button',
            className: 'icon-btn',
            onClick: () => {
              draftMappings.splice(idx, 1);
              rebuildMappingRows();
            },
          },
          [createSvgIcon('trash', { size: 12 })]
        );

        const rowNode = h('div', { className: 'family-member-row' }, [
          h('div', { className: 'family-member-top' }, [
            h('div', { className: 'family-member-ident' }, [ruleToggle.el, modeSelect.el, ruleBadge]),
            delBtn,
          ]),
          h('div', { className: 'dual-grid' }, [subdirInput, localInput]),
        ]);
        mappingsListEl.appendChild(rowNode);
      });
    }

    function collectActiveTypedToken() {
      if (draftProvider === 'gitlab') {
        return String(gitlabTokenInput.value || '').trim();
      }
      return String(tokenInput.value || '').trim();
    }

    function collectDraftConfig() {
      const wsRoot = String(workspaceRootInput.value || '').trim() || '~/TeamProjects';
      const ghUrl = String(repoInput.value || '').trim() || DEFAULT_GITHUB_BACKUP_URL;
      const glUrl = String(gitlabRepoInput.value || '').trim();
      const activeUrl = draftProvider === 'gitlab' ? glUrl : ghUrl;
      return {
        enabled: draftEnabled,
        provider: draftProvider,
        repoUrl: activeUrl,
        githubRepoUrl: ghUrl,
        gitlabRepoUrl: glUrl,
        tlsVerify: draftProvider === 'gitlab' ? draftTlsVerify : true,
        branch: String(branchInput.value || 'main').trim() || 'main',
        authMode: draftAuthMode,
        proxyMode: 'follow_plugin',
        pollIntervalSec: Number(pollInput.value || 300),
        workspaceBackup: {
          enabled: draftEnabled,
          localRoot: wsRoot,
          matchMode: draftMatchMode,
          ignoreBuildDirs: draftIgnoreBuildDirs,
        },
        mappings: draftMappings.map((m) => ({ ...m })),
      };
    }

    function renderConfig(cfg) {
      if (!cfg) return;
      draftEnabled = Boolean(cfg.enabled);
      draftProvider = cfg.provider === 'gitlab' ? 'gitlab' : 'github';
      draftAuthMode = cfg.authMode || 'token';
      draftTlsVerify = cfg.tlsVerify === undefined ? true : Boolean(cfg.tlsVerify);
      hasSavedGithubToken = Boolean(cfg.hasGithubToken ?? (draftProvider === 'github' && cfg.hasToken));
      hasSavedGitlabToken = Boolean(cfg.hasGitlabToken ?? (draftProvider === 'gitlab' && cfg.hasToken));
      if (cfg.effectiveOwnerPrefix) {
        currentOwnerPrefix = String(cfg.effectiveOwnerPrefix);
      }
      const ws = cfg.workspaceBackup && typeof cfg.workspaceBackup === 'object' ? cfg.workspaceBackup : null;
      workspaceRootInput.value = String(ws?.localRoot || '~/TeamProjects');
      draftMatchMode = ws?.matchMode || 'all-projects';
      draftIgnoreBuildDirs = Array.isArray(ws?.ignoreBuildDirs) && ws.ignoreBuildDirs.length > 0
        ? [...ws.ignoreBuildDirs]
        : ['Debug', 'Release'];
      draftGithubRepoUrl =
        cfg.githubRepoUrl ||
        (draftProvider === 'github' && cfg.repoUrl ? cfg.repoUrl : DEFAULT_GITHUB_BACKUP_URL);
      draftGitlabRepoUrl =
        cfg.gitlabRepoUrl || (draftProvider === 'gitlab' && cfg.repoUrl ? cfg.repoUrl : '');
      repoInput.value = draftGithubRepoUrl;
      gitlabRepoInput.value = draftGitlabRepoUrl;
      branchInput.value = cfg.branch || 'main';
      pollInput.value = String(cfg.pollIntervalSec || 300);
      tokenInput.value = '';
      gitlabTokenInput.value = '';
      patchText(enableDescEl, t('gitsync.enableDesc', { prefix: currentOwnerPrefix }));
      enableToggle.setProps({ modelValue: draftEnabled, ariaLabel: t('gitsync.enableLabel') });
      providerSwitch.setProps({
        ariaLabel: t('gitsync.providerLabel'),
        modelValue: draftProvider,
        options: getProviderOptions(),
      });
      authSelect.setProps({ modelValue: draftAuthMode, options: getAuthModeOptions() });
      syncProviderVisibility();
      draftMappings = Array.isArray(cfg.mappings) ? cfg.mappings.map((m) => ({ ...m })) : [];
      rebuildMappingRows();
    }

    function renderStatus(st) {
      latestStatus = st || null;
      const state = st?.state || 'disabled';
      const conflicts = Array.isArray(st?.conflicts) ? st.conflicts : [];
      const badgeLabel =
        conflicts.length > 0
          ? t('gitsync.statusConflict')
          : state === 'synced'
            ? t('gitsync.statusSynced')
            : state === 'backoff'
              ? t('gitsync.statusBackoff')
              : state === 'idle'
                ? t('gitsync.statusIdle')
                : t('gitsync.statusDisabled');
      patchText(stateBadge, badgeLabel);
      patchClasses(stateBadge, {
        'is-ok': conflicts.length === 0 && state === 'synced',
        'is-warn': conflicts.length === 0 && state === 'backoff',
        'is-danger': conflicts.length > 0 || state === 'error',
      });

      patchAttr(conflictBanner, 'hidden', conflicts.length === 0);
      if (conflicts.length > 0) {
        patchText(
          conflictText,
          t('gitsync.conflictBanner', {
            count: conflicts.length,
            branch: conflicts[0]?.backupBranch || 'conflict-backup',
          })
        );
      }
      rebuildMappingRows();
    }

    async function load(force = false) {
      if (disposed || (loaded && !force)) return;
      try {
        const res = await requestGitSyncState();
        if (disposed) return;
        loaded = true;
        if (res?.config) renderConfig(res.config);
        if (res?.status) renderStatus(res.status);
      } catch {
        // Keep default UI when offline
      }
    }

    async function saveConfig() {
      if (busy || disposed) return;
      busy = true;
      patchAttr(saveBtn, 'disabled', true);
      feedback.show(t('settings.saving'), 0);
      try {
        const typedToken = collectActiveTypedToken();
        const res = await postGitSyncAction({
          action: 'save_config',
          config: collectDraftConfig(),
          ...(typedToken ? { token: typedToken } : {}),
          triggerSync: draftEnabled,
        });
        if (disposed) return;
        if (res?.ok) {
          if (res.config) renderConfig(res.config);
          if (res.status) renderStatus(res.status);
          feedback.show(t('gitsync.savedMsg'), 2400);
          void fetchTelemetry({ force: false });
        } else {
          feedback.show(res?.error || t('gitsync.actionFailedMsg'), 4000);
        }
      } catch (err) {
        if (!disposed) feedback.show(err?.message || t('gitsync.actionFailedMsg'), 4000);
      } finally {
        busy = false;
        if (!disposed) patchAttr(saveBtn, 'disabled', false);
      }
    }

    async function testConnection() {
      if (busy || disposed) return;
      busy = true;
      patchAttr(testBtn, 'disabled', true);
      feedback.show(t('settings.gen.checkingMsg'), 0);
      try {
        const typedToken = collectActiveTypedToken();
        const res = await postGitSyncAction({
          action: 'test_connection',
          config: collectDraftConfig(),
          ...(typedToken ? { token: typedToken } : {}),
        });
        if (disposed) return;
        if (res?.ok) {
          const shaShort = res.remoteSha ? res.remoteSha.slice(0, 7) : 'empty';
          feedback.show(t('gitsync.testOkMsg', { sha: shaShort }), 3500);
        } else {
          feedback.show(res?.error || t('gitsync.actionFailedMsg'), 4500);
        }
      } catch (err) {
        if (!disposed) feedback.show(err?.message || t('gitsync.actionFailedMsg'), 4500);
      } finally {
        busy = false;
        if (!disposed) patchAttr(testBtn, 'disabled', false);
      }
    }

    async function syncNow() {
      if (busy || disposed) return;
      busy = true;
      patchAttr(syncNowBtn, 'disabled', true);
      feedback.show(t('settings.gen.syncingMsg'), 0);
      try {
        const typedToken = collectActiveTypedToken();
        await postGitSyncAction({
          action: 'save_config',
          config: collectDraftConfig(),
          ...(typedToken ? { token: typedToken } : {}),
        });
        const res = await postGitSyncAction({ action: 'sync_now' });
        if (disposed) return;
        if (res?.status) renderStatus(res.status);
        if (res?.ok || res?.hasConflict) {
          feedback.show(t('gitsync.syncDoneMsg'), 3000);
        } else {
          feedback.show(res?.error || t('gitsync.actionFailedMsg'), 4500);
        }
        void fetchTelemetry({ force: false });
      } catch (err) {
        if (!disposed) feedback.show(err?.message || t('gitsync.actionFailedMsg'), 4500);
      } finally {
        busy = false;
        if (!disposed) patchAttr(syncNowBtn, 'disabled', false);
      }
    }

    function refreshLabels() {
      patchText(titleText, t('gitsync.title'));
      patchText(ackConflictBtnText, t('gitsync.ackConflictBtn'));
      patchText(enableLabelEl, t('gitsync.enableLabel'));
      patchText(enableDescEl, t('gitsync.enableDesc', { prefix: currentOwnerPrefix }));
      patchText(providerLabelEl, t('gitsync.providerLabel'));
      patchText(gitlabRepoLabelEl, t('gitsync.gitlabRepoLabel'));
      patchAttr(gitlabRepoInput, 'placeholder', t('gitsync.gitlabRepoPlaceholder'));
      patchText(gitlabTokenLabelEl, t('gitsync.gitlabTokenLabel'));
      patchText(gitlabSelfSignedLabelEl, t('gitsync.gitlabSelfSignedLabel'));
      patchText(workspaceRootLabelEl, t('gitsync.workspaceRootLabel'));
      patchAttr(workspaceRootInput, 'placeholder', t('gitsync.workspaceRootPlaceholder'));
      patchText(
        advancedBtnText,
        advancedOpen ? t('gitsync.advancedHideBtn') : t('gitsync.advancedShowBtn')
      );
      patchText(repoLabelEl, t('gitsync.repoLabel'));
      patchText(branchLabelEl, t('gitsync.branchLabel'));
      patchText(pollLabelEl, t('gitsync.pollLabel'));
      patchText(authLabelEl, t('gitsync.authLabel'));
      patchText(tokenLabelEl, t('gitsync.tokenLabel'));
      patchText(mappingsTitleEl, t('gitsync.mappingsTitle'));
      patchText(addRuleBtnText, t('gitsync.addRuleBtn'));
      patchText(saveBtnText, t('gitsync.saveBtn'));
      patchText(testBtnText, t('gitsync.testBtn'));
      patchText(syncNowBtnText, t('gitsync.syncNowBtn'));
      providerSwitch.setProps({
        ariaLabel: t('gitsync.providerLabel'),
        modelValue: draftProvider,
        options: getProviderOptions(),
      });
      authSelect.setProps({ modelValue: draftAuthMode, options: getAuthModeOptions() });
      syncProviderVisibility();
      if (latestStatus) renderStatus(latestStatus);
      else patchText(stateBadge, t('gitsync.statusDisabled'));
    }

    onCleanup(() => {
      disposed = true;
      clearMappingRowDestroyers();
      enableToggle.destroy();
      providerSwitch.destroy();
      authSelect.destroy();
    });

    return {
      el: cardPanel.el,
      refs: {
        load,
        refreshLabels,
        renderStatus,
      },
    };
  },
});
