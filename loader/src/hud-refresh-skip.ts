/**
 * MZ: skip redundant timer-polled redraws of Window_CustomHUD (Hakubox_StateInfo).
 *
 * Hakubox_StateInfo's Window_CustomHUD calls this.refresh() every `refreshRate` frames (~6 frames),
 * clearing a 2x-hires window bitmap and CPU-blitting 4 full PNGs + text elements (13-15 ms per
 * redraw on Switch 2), even when none of the displayed state changed.
 *
 * Here, updateContent() computes a cheap fingerprint of the HUD's inputs (the 4 status pictures'
 * names + readiness, plus any variables/switches/HP referenced by `_elements`). When nothing has
 * changed and all 4 pictures were already ready when last drawn, refresh() is skipped.
 */

type LogFn = (msg: string) => void;

interface ElemWatch {
  vars: number[];
  sws: number[];
  hasHp: boolean;
  dynamicCond: boolean;
}

function analyzeElements(elements: any[]): ElemWatch {
  const vars = new Set<number>();
  const sws = new Set<number>();
  let hasHp = false;
  let dynamicCond = false;
  for (const elem of elements) {
    const content = String(elem?.['Content'] ?? '');
    const cond = String(elem?.['Visible Condition'] ?? '').trim();
    // The plugin's TextParser: {V5}, {V5:pad3}, {S6?on:off}, {HP1} / {MHP1}
    for (const m of content.matchAll(/\{V(\d+)(?::pad\d+)?\}/gi)) vars.add(Number(m[1]));
    for (const m of content.matchAll(/\{S(\d+)\?/gi)) sws.add(Number(m[1]));
    if (/\{M?HP\d+\}/i.test(content)) hasHp = true;
    // Then drawTextEx: \V[n] is a variable; other codes that show changing values (names, gold, ...) can't be
    // watched cheaply, so such a HUD is always redrawn.
    for (const m of content.matchAll(/\\V\[(\d+)\]/gi)) vars.add(Number(m[1]));
    if (/\\(N|P|G)\b|\\(N|P)\[/i.test(content)) dynamicCond = true;
    if (cond) {
      for (const m of cond.matchAll(/\$gameVariables\.value\((\d+)\)/g)) vars.add(Number(m[1]));
      for (const m of cond.matchAll(/\$gameSwitches\.value\((\d+)\)/g)) sws.add(Number(m[1]));
      const stripped = cond.replace(/\$game(Variables|Switches)\.value\(\d+\)/g, '');
      if (/[a-zA-Z_$]/.test(stripped.replace(/\b(true|false|null|undefined)\b/g, ''))) {
        dynamicCond = true;
      }
    }
  }
  return { vars: [...vars], sws: [...sws], hasHp, dynamicCond };
}

export function installHudRefreshSkip(runtime: Record<string, any>, log?: LogFn): boolean {
  const SM = runtime.Scene_Map?.prototype;
  if (!SM || SM.__drHudRefreshSkip) return false;
  let installedAny = false;
  if (typeof SM.createCustomHUD === 'function') {
    SM.__drHudRefreshSkip = true;
    installedAny = true;

  let patchedProto = false;
  let logged = false;
  let skippedTotal = 0;

  const stateKey = (win: any): string | null => {
    const gv = runtime.$gameVariables;
    const gs = runtime.$gameSwitches;
    const IM = runtime.ImageManager;
    if (!gv || !gs || !IM || typeof IM.loadPicture !== 'function') return null;

    const elems = Array.isArray(win._elements) ? win._elements : [];
    let watch: ElemWatch | undefined = win.__drElemWatch;
    if (!watch) {
      watch = analyzeElements(elems);
      win.__drElemWatch = watch;
    }
    if (watch.dynamicCond) return null;

    const dayCount = gv.value(5);
    const isNight = gs.value(6);
    const lustLevel = gv.value(8);
    const lang = runtime.TranslateUtils?.currentLanguage || runtime.$dataSystem?.locale || 'zh-CN';

    const safeLust = Math.max(0, Math.min(3, lustLevel));
    const safeDay = Math.max(1, Math.min(5, dayCount));
    const timePrefix = isNight ? 'night' : 'day';
    const pics = [`bg_${safeLust}`, `fg_${lang}`, `${timePrefix}_${lang}`, `day_${safeDay}`];
    let readyMask = 0;
    for (let i = 0; i < pics.length; i++) {
      const b = IM.loadPicture('status/' + pics[i]);
      if (b?.isReady?.()) readyMask |= (1 << i);
    }
    // If any picture is still loading, don't cache as final until all 4 are ready.
    if (readyMask !== 0b1111) return null;

    let key = `${safeLust}|${safeDay}|${isNight ? 1 : 0}|${lang}|${elems.length}`;
    if (watch.vars.length) {
      for (const id of watch.vars) key += `|v${id}=${gv.value(id)}`;
    }
    if (watch.sws.length) {
      for (const id of watch.sws) key += `|s${id}=${gs.value(id) ? 1 : 0}`;
    }
    if (watch.hasHp) {
      const members = runtime.$gameParty?.members?.() || [];
      for (let i = 0; i < members.length; i++) {
        key += `|h${i}=${members[i]?.hp}/${members[i]?.mhp}`;
      }
    }
    return key;
  };

  const patchWindowProto = (win: any) => {
    const proto = Object.getPrototypeOf(win);
    if (!proto || proto.__drHudSkip || typeof proto.updateContent !== 'function' || typeof proto.refresh !== 'function') {
      return;
    }
    if (typeof proto.drawCustomHStatus !== 'function') return;
    proto.__drHudSkip = true;
    patchedProto = true;

    let inUpdateContent = false;
    const origRefresh = proto.refresh;
    proto.refresh = function (this: any) {
      const key = stateKey(this);
      if (inUpdateContent && key !== null && key === this.__drHudKey) {
        skippedTotal++;
        if (!logged) {
          logged = true;
          log?.('[mz-compat] Window_CustomHUD: unchanged periodic redraws skipped');
        }
        return;
      }
      const r = origRefresh.apply(this, arguments as any);
      this.__drHudKey = key;
      return r;
    };

    const origUpdateContent = proto.updateContent;
    proto.updateContent = function (this: any) {
      inUpdateContent = true;
      try {
        return origUpdateContent.apply(this, arguments as any);
      } finally {
        inUpdateContent = false;
      }
    };
  };

  const origCreate = SM.createCustomHUD;
  SM.createCustomHUD = function (this: any) {
    const r = origCreate.apply(this, arguments as any);
    if (!patchedProto && this._customHudWindow) {
      try { patchWindowProto(this._customHudWindow); } catch { /* ignore */ }
    }
    return r;
  };

  // Also fix Hakubox_SimpleQuest's Sprite_QuestHUD running a duplicate 84ms refresh() 15 frames
  // after every map load because _lastVisibleState starts as "" instead of the state already drawn.
  const SS = runtime.Spriteset_Map?.prototype;
  if (SS && typeof SS.createQuestHud === 'function' && !SS.__drQuestHudSkip) {
    SS.__drQuestHudSkip = true;
    let questProtoPatched = false;
    let questLogged = false;
    const origCreateQuest = SS.createQuestHud;
    SS.createQuestHud = function (this: any) {
      const r = origCreateQuest.apply(this, arguments as any);
      if (!questProtoPatched && this._questHud) {
        const qp = Object.getPrototypeOf(this._questHud);
        if (qp && typeof qp.checkVisibilityCondition === 'function' && typeof qp.refresh === 'function' && !qp.__drQuestDup) {
          qp.__drQuestDup = true;
          questProtoPatched = true;
          const origQRefresh = qp.refresh;
          qp.refresh = function (this: any) {
            this.__drQuestDrawn = true;
            return origQRefresh.apply(this, arguments as any);
          };
          const origCheck = qp.checkVisibilityCondition;
          qp.checkVisibilityCondition = function (this: any) {
            const gs = runtime.$gameSystem;
            if (this.__drQuestDrawn && !this._lastVisibleState && gs && typeof gs.requestHudRefresh === 'function') {
              const origReq = gs.requestHudRefresh;
              gs.requestHudRefresh = () => {};
              try {
                return origCheck.apply(this, arguments as any);
              } finally {
                gs.requestHudRefresh = origReq;
                if (!questLogged) {
                  questLogged = true;
                  log?.('[mz-compat] Sprite_QuestHUD: skipped duplicate baseline refresh after map load');
                }
              }
            }
            return origCheck.apply(this, arguments as any);
          };
        }
      }
      return r;
    };
  }

    SM.__drHudSkipStats = () => ({ skippedTotal });
  }

  // Also skip unchanged per-frame redraws of DCP_MapUI's full-screen 1152x648 HUD (drawDcpHud)
  if (typeof SM.drawDcpHud === 'function' && !SM.__drDcpHudSkip) {
    SM.__drDcpHudSkip = true;
    installedAny = true;
    let dcpHudLogged = false;
    let dcpHudSkipped = 0;
    const origDrawDcpHud = SM.drawDcpHud;

    const statusKey = (abilities: any, model: any, unit: any): string => {
      if (!abilities || typeof abilities.statusList !== 'function' || !unit) return '';
      const list = abilities.statusList(model, unit);
      if (!Array.isArray(list) || list.length === 0) return '';
      let out = '';
      for (let i = 0; i < list.length; i++) out += (i ? ',' : '') + String(list[i]?.badge ?? '');
      return out;
    };

    const dcpHudKey = (scene: any): string | null => {
      const N = runtime.DCPNative;
      if (!N || typeof N.active !== 'function') return null;
      if (!N.active()) return 'inactive';
      const dl = runtime.DCPDailyLife;
      if (dl?.isSleepFastForwarding?.()) return null;
      const model = N.model;
      const s = model?.state;
      if (!s || !s.hero || !s.heroine) return null;

      // Keep animating for 2.5s whenever arousal/depravity changes (stepMeterGain animation)
      const arousal = Number(model.noelArousal || 0);
      const dep = Number(s.noelStatus?.depravity || 0);
      const meterTag = `${arousal}|${dep}`;
      const now = performance.now();
      if (scene.__drDcpMeterTag !== undefined && scene.__drDcpMeterTag !== meterTag) {
        scene.__drDcpAnimUntil = now + 2500;
      }
      scene.__drDcpMeterTag = meterTag;
      if (scene.__drDcpAnimUntil && now < scene.__drDcpAnimUntil) return null;

      const mapUi = runtime.DCPMapUI;
      if (mapUi && typeof mapUi.headerFace === 'function') {
        const hf = mapUi.headerFace('hero');
        if (hf?.bitmap && !hf.bitmap.isReady?.()) return null;
      }
      const g = s.heroine;
      const showNoel = !runtime.$gameTemp?._dcpEndingHideNoel &&
        (s.headerNoelAdjacent || (g.status === 'down' && Array.isArray(model.heroes) && model.heroes.includes(g)));
      if (showNoel && mapUi && typeof mapUi.headerFace === 'function') {
        const gf = mapUi.headerFace('heroine');
        if (gf?.bitmap && !gf.bitmap.isReady?.()) return null;
      }

      const actors = runtime.$gameActors;
      const heroId = N.ACTORS?.hero;
      const heroineId = N.ACTORS?.heroine;
      const hAct = actors?.actor?.(heroId);
      const gAct = actors?.actor?.(heroineId);
      const h = s.hero;
      const abilities = runtime.DCPEnemyAbilities;
      const clockPaused = Boolean(runtime.DCPDailyLifeClock?.isClockPaused?.()) &&
        !runtime.DCPXHardmode?.clockRunsInTalk?.(scene);
      const day = dl?.displayedDay?.() ?? s.day;
      const clock = typeof dl?.clockText === 'function' ? dl.clockText() : '';
      const gold = runtime.$gameParty?.gold?.() ?? 0;
      const unlocked = Boolean(runtime.DCPNoelStatus?.canReadPrivate?.()) ? 1 : 0;
      const st = runtime.$gameSystem?._dcpxStamina;
      const stKey = st ? `${st.hero}:${st.heroine}:${st.wear ?? ''}` : '';
      const locale = runtime.DCP?.locale || runtime.$dataSystem?.locale || '';
      const hItems = typeof N.itemCount === 'function' ? `${N.itemCount(heroId)}/${N.itemLimit?.(heroId)}` : '';
      const gItems = showNoel && typeof N.itemCount === 'function' ? `${N.itemCount(heroineId)}/${N.itemLimit?.(heroineId)}` : '';

      let key = `${s.revision}|${s.turn}|${day}|${clock}|${clockPaused ? 1 : 0}|${gold}|${meterTag}|${unlocked}|${stKey}|${locale}`;
      key += `|H:${h.name}:${h.hp}/${h.maxHp}:${hAct?.level}:${hAct?.mp}/${hAct?.mmp}:${hAct?.tp}:${hItems}:${statusKey(abilities, model, h)}`;
      if (showNoel) {
        key += `|G:${g.name}:${g.status}:${g.hp}/${g.maxHp}:${gAct?.level}:${gAct?.mp}/${gAct?.mmp}:${gAct?.tp}:${gItems}:${statusKey(abilities, model, g)}`;
      }
      return key;
    };

    SM.drawDcpHud = function (this: any) {
      if (!this._dcpHud?.bitmap) return origDrawDcpHud.apply(this, arguments as any);
      const key = dcpHudKey(this);
      if (key !== null && key === this.__drDcpHudKey) {
        dcpHudSkipped++;
        if (!dcpHudLogged) {
          dcpHudLogged = true;
          log?.('[mz-compat] DCP_MapUI: unchanged drawDcpHud redraws skipped');
        }
        return;
      }
      const r = origDrawDcpHud.apply(this, arguments as any);
      this.__drDcpHudKey = key;
      return r;
    };

    SM.__drDcpHudSkipStats = () => ({ skipped: dcpHudSkipped });
  }

  return installedAny;
}
