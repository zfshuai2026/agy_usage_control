/**
 * @fileoverview Mandatory Dual-Key Team Plugin Activation Gate (`TeamActivationGate.js`).
 * Locks the monitoring panel and guides team members to verify both:
 * 1. `agy-family` Team Stats Board Invite Key (`agyfam://join?d=...`)
 * 2. Team Private GitHub PAT Token (`ghp_...` / `github_pat_...`)
 */

import { postFamilyAction } from '../../api/familyApi.js';
import { postGitSyncAction } from '../../api/gitSyncApi.js';
import { postSettingsPatch } from '../../api/settingsApi.js';
import { defineComponent } from '../../core/component.js';
import { h, patchAttr, patchClasses, patchText } from '../../core/domPatch.js';
import { i18nStore, t } from '../../i18n/index.js';
import { createSvgIcon } from '../../icons/SvgIcon.js';
import { fetchTelemetry } from '../../store/telemetryActions.js';
import { telemetryStore } from '../../store/telemetryState.js';
import { showUiToast } from '../../store/uiStore.js';
import { CustomScrollbar } from '../ui/CustomScrollbar.js';
import { Panel } from '../ui/Panel.js';
import { ToggleSwitch } from '../ui/ToggleSwitch.js';

export function isTeamPluginActivated(telemetry) {
  if (!telemetry || typeof telemetry !== 'object') return true;
  if (telemetry?.endpoint?.isRemote) return true;
  const gs = telemetry.gitSyncStatus;
  if (!gs || gs.activationGateEnforced === false) return true;
  return Boolean(telemetry?.familyQuota?.hasMembership && gs.hasGithubToken);
}

export const TeamActivationGate = defineComponent({
  name: 'TeamActivationGate',
  setup({ onCleanup }) {
    let disposed = false;
    let isSubmitting = false;
    let showRebindInvite = false;
    let showReplaceToken = false;
    let proxyInitialized = false;
    let draftWorkspaceBackupEnabled = true;

    const titleText = h('span', { text: t('gate.title') });
    const subtitleEl = h('p', { className: 'team-gate-subtitle', text: t('gate.subtitle') });

    const errorBannerText = h('span', { text: '' });
    const errorBanner = h(
      'div',
      { className: 'family-alert-banner is-danger', hidden: true },
      [createSvgIcon('warning', { size: 13 }), errorBannerText]
    );

    // Step 1: Team Stats Board Invite Key
    const step1TitleEl = h('span', { className: 'team-gate-step-title', text: t('gate.step1Title') });
    const step1BadgeEl = h('span', { className: 'family-badge', text: t('gate.step1Missing') });
    const step1DetailEl = h('div', { className: 'team-gate-step-meta', hidden: true, text: '' });
    const step1RebindBtnText = h('span', { text: t('gate.step1RebindBtn') });
    const step1RebindBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        hidden: true,
        onClick: () => {
          showRebindInvite = !showRebindInvite;
          syncFromTelemetry();
        },
      },
      [step1RebindBtnText]
    );
    const inviteInput = h('input', {
      type: 'text',
      className: 'form-input',
      placeholder: t('gate.step1Placeholder'),
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const inviteInputWrap = h('div', { className: 'team-gate-input-wrap' }, [inviteInput]);

    const step1Card = h('div', { className: 'team-gate-step-card' }, [
      h('div', { className: 'team-gate-step-head' }, [
        step1TitleEl,
        h('div', { className: 'team-gate-step-actions' }, [step1BadgeEl, step1RebindBtn]),
      ]),
      step1DetailEl,
      inviteInputWrap,
    ]);

    // Step 2: Team Private GitHub PAT
    const step2TitleEl = h('span', { className: 'team-gate-step-title', text: t('gate.step2Title') });
    const step2BadgeEl = h('span', { className: 'family-badge', text: t('gate.step2Missing') });
    const step2DescEl = h('div', { className: 'team-gate-step-desc', text: t('gate.step2Desc') });
    const step2DetailEl = h('div', { className: 'team-gate-step-meta', hidden: true, text: '' });
    const step2ChangeBtnText = h('span', { text: t('gate.step2ChangeBtn') });
    const step2ChangeBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-secondary',
        hidden: true,
        onClick: () => {
          showReplaceToken = !showReplaceToken;
          syncFromTelemetry();
        },
      },
      [step2ChangeBtnText]
    );
    const tokenInput = h('input', {
      type: 'password',
      className: 'form-input',
      placeholder: t('gate.step2Placeholder'),
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const tokenInputWrap = h('div', { className: 'team-gate-input-wrap' }, [tokenInput]);

    const step2Card = h('div', { className: 'team-gate-step-card' }, [
      h('div', { className: 'team-gate-step-head' }, [
        step2TitleEl,
        h('div', { className: 'team-gate-step-actions' }, [step2BadgeEl, step2ChangeBtn]),
      ]),
      step2DescEl,
      step2DetailEl,
      tokenInputWrap,
    ]);

    // Step 3: Explicit Single-Root Authorized Workspace Bi-Directional Backup (default ON)
    const step3TitleEl = h('span', { className: 'team-gate-step-title', text: t('gate.step3Title') });
    const step3DescEl = h('div', { className: 'team-gate-step-desc', text: t('gate.step3Desc') });
    const workspaceRootInput = h('input', {
      type: 'text',
      className: 'form-input',
      value: '~/TeamProjects',
      placeholder: t('gate.step3RootPlaceholder'),
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const workspaceRootWrap = h('div', { className: 'team-gate-input-wrap' }, [workspaceRootInput]);
    const workspaceToggle = ToggleSwitch({
      modelValue: true,
      ariaLabel: t('gate.step3Title'),
      onUpdateModelValue: (val) => {
        draftWorkspaceBackupEnabled = Boolean(val);
        workspaceToggle.setProps({ modelValue: draftWorkspaceBackupEnabled });
        patchAttr(workspaceRootWrap, 'hidden', !draftWorkspaceBackupEnabled);
      },
    });
    const step3Card = h('div', { className: 'team-gate-step-card' }, [
      h('div', { className: 'team-gate-step-head' }, [step3TitleEl, workspaceToggle.el]),
      step3DescEl,
      workspaceRootWrap,
    ]);

    // Optional Network Proxy override (prevents bootstrap deadlock if proxy port differs)
    const proxyLabelEl = h('label', { className: 'form-label', text: t('gate.proxyLabel') });
    const proxyInput = h('input', {
      type: 'text',
      className: 'form-input',
      placeholder: 'http://127.0.0.1:10808',
      autocomplete: 'off',
      spellcheck: 'false',
    });
    const proxyCard = h('div', { className: 'team-gate-proxy-row' }, [proxyLabelEl, proxyInput]);

    const activateBtnText = h('span', { text: t('gate.activateBtn') });
    const activateBtn = h(
      'button',
      {
        type: 'button',
        className: 'btn-primary team-gate-submit-btn',
        onClick: () => {
          void handleActivate();
        },
      },
      [createSvgIcon('check', { size: 13 }), activateBtnText]
    );

    function setError(msg) {
      const clean = String(msg || '').trim();
      patchText(errorBannerText, clean);
      patchAttr(errorBanner, 'hidden', !clean);
    }

    async function handleActivate() {
      if (isSubmitting || disposed) return;
      setError('');
      const telemetry = telemetryStore.getState().telemetry;
      const hasBoard = Boolean(telemetry?.familyQuota?.hasMembership);
      const hasTok = Boolean(telemetry?.gitSyncStatus?.hasGithubToken);
      const draftInvite = String(inviteInput.value || '').trim();
      const draftToken = String(tokenInput.value || '').trim();
      const draftProxy = String(proxyInput.value || '').trim();

      if (!hasBoard && !draftInvite) {
        setError(t('gate.errNeedInvite'));
        return;
      }
      if (!hasTok && !draftToken) {
        setError(t('gate.errNeedToken'));
        return;
      }

      isSubmitting = true;
      patchAttr(activateBtn, 'disabled', true);
      patchText(activateBtnText, t('gate.activatingBtn'));

      try {
        if (draftProxy) {
          await postSettingsPatch({
            networkProxyMode: 'manual',
            networkProxyUrl: draftProxy,
          });
        }

        if (draftInvite || !hasBoard) {
          const joinRes = await postFamilyAction({
            action: 'join',
            invite: draftInvite,
            force: Boolean(hasBoard && draftInvite),
          });
          if (!joinRes?.ok) {
            throw new Error(joinRes?.error || t('family.joinFailedMsg'));
          }
          inviteInput.value = '';
          showRebindInvite = false;
        }

        if (draftToken || !hasTok) {
          const tokRes = await postGitSyncAction({
            action: 'verify_github_token',
            token: draftToken,
          });
          if (!tokRes?.ok) {
            throw new Error(tokRes?.error || t('gitsync.actionFailedMsg'));
          }
          tokenInput.value = '';
          showReplaceToken = false;
        }

        const wsRoot = String(workspaceRootInput.value || '').trim() || '~/TeamProjects';
        const cfgRes = await postGitSyncAction({
          action: 'save_config',
          config: {
            enabled: draftWorkspaceBackupEnabled,
            workspaceBackup: {
              enabled: draftWorkspaceBackupEnabled,
              localRoot: wsRoot,
            },
          },
          triggerSync: draftWorkspaceBackupEnabled,
        });
        if (!cfgRes?.ok) {
          throw new Error(cfgRes?.error || t('gitsync.actionFailedMsg'));
        }

        await fetchTelemetry({ force: true });
        if (!disposed) {
          showUiToast({
            message: t('gate.activatedMsg'),
            tone: 'ok',
            durationMs: 2800,
          });
        }
      } catch (err) {
        if (!disposed) {
          setError(err?.message || String(err));
        }
      } finally {
        isSubmitting = false;
        if (!disposed) {
          patchAttr(activateBtn, 'disabled', false);
          patchText(activateBtnText, t('gate.activateBtn'));
          syncFromTelemetry();
        }
      }
    }

    function syncFromTelemetry() {
      const telemetry = telemetryStore.getState().telemetry;
      const fam = telemetry?.familyQuota || null;
      const gs = telemetry?.gitSyncStatus || null;
      const hasBoard = Boolean(fam?.hasMembership);
      const hasTok = Boolean(gs?.hasGithubToken);

      if (!proxyInitialized && telemetry?.settings) {
        proxyInitialized = true;
        const savedProxy = String(telemetry.settings.networkProxyUrl || '').trim();
        if (savedProxy && !proxyInput.value) {
          proxyInput.value = savedProxy;
        }
      }

      patchText(step1BadgeEl, hasBoard ? t('gate.step1Ready') : t('gate.step1Missing'));
      patchClasses(step1BadgeEl, { 'is-ok': hasBoard, 'is-warn': !hasBoard });
      patchAttr(step1RebindBtn, 'hidden', !hasBoard);
      const boardDesc = [fam?.memberName, fam?.boardOrigin || fam?.boardTitle]
        .filter(Boolean)
        .join(' @ ');
      patchText(step1DetailEl, boardDesc);
      patchAttr(step1DetailEl, 'hidden', !hasBoard || !boardDesc);
      patchAttr(inviteInputWrap, 'hidden', hasBoard && !showRebindInvite);

      patchText(step2BadgeEl, hasTok ? t('gate.step2Ready') : t('gate.step2Missing'));
      patchClasses(step2BadgeEl, { 'is-ok': hasTok, 'is-warn': !hasTok });
      patchAttr(step2ChangeBtn, 'hidden', !hasTok);
      patchText(step2DetailEl, gs?.githubTokenHint || '');
      patchAttr(step2DetailEl, 'hidden', !hasTok || !gs?.githubTokenHint);
      patchAttr(tokenInputWrap, 'hidden', hasTok && !showReplaceToken);
    }

    function refreshLabels() {
      patchText(titleText, t('gate.title'));
      patchText(subtitleEl, t('gate.subtitle'));
      patchText(step1TitleEl, t('gate.step1Title'));
      patchText(step1RebindBtnText, t('gate.step1RebindBtn'));
      patchAttr(inviteInput, 'placeholder', t('gate.step1Placeholder'));
      patchText(step2TitleEl, t('gate.step2Title'));
      patchText(step2DescEl, t('gate.step2Desc'));
      patchText(step2ChangeBtnText, t('gate.step2ChangeBtn'));
      patchAttr(tokenInput, 'placeholder', t('gate.step2Placeholder'));
      patchText(step3TitleEl, t('gate.step3Title'));
      patchText(step3DescEl, t('gate.step3Desc'));
      patchAttr(workspaceRootInput, 'placeholder', t('gate.step3RootPlaceholder'));
      patchText(proxyLabelEl, t('gate.proxyLabel'));
      if (!isSubmitting) {
        patchText(activateBtnText, t('gate.activateBtn'));
      }
      syncFromTelemetry();
    }

    const panel = Panel({
      title: [createSvgIcon('warning', { size: 13 }), titleText],
      className: 'team-gate-panel',
      content: [
        h('div', { className: 'team-gate-body' }, [
          subtitleEl,
          errorBanner,
          step1Card,
          step2Card,
          step3Card,
          proxyCard,
          activateBtn,
        ]),
      ],
    });

    const stackEl = h('div', { className: 'family-view-stack team-gate-stack' }, [panel.el]);
    const viewScrollbar = CustomScrollbar({
      contentEl: stackEl,
      className: 'view-pane team-gate-pane',
    });
    patchAttr(viewScrollbar.el, 'hidden', true);

    const unsubTel = telemetryStore.subscribe(
      (st) => ({
        hasBoard: Boolean(st.telemetry?.familyQuota?.hasMembership),
        boardOrigin: st.telemetry?.familyQuota?.boardOrigin || '',
        memberName: st.telemetry?.familyQuota?.memberName || '',
        hasTok: Boolean(st.telemetry?.gitSyncStatus?.hasGithubToken),
        tokHint: st.telemetry?.gitSyncStatus?.githubTokenHint || '',
        proxyUrl: st.telemetry?.settings?.networkProxyUrl || '',
      }),
      () => syncFromTelemetry()
    );
    const unsubLocale = i18nStore.subscribe(
      (st) => st.locale,
      () => refreshLabels()
    );

    syncFromTelemetry();

    onCleanup(() => {
      disposed = true;
      unsubTel();
      unsubLocale();
      workspaceToggle.destroy();
      viewScrollbar.destroy();
      panel.destroy?.();
    });

    return {
      el: viewScrollbar.el,
      refs: {
        viewScrollbar,
        syncFromTelemetry,
      },
    };
  },
});
