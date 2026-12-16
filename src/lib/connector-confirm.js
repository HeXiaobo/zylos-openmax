/**
 * Connector write confirmation (OPENM-1239): the per-org switch + scope, the
 * card shape, and the gate conn.invoke runs before a write is sent.
 *
 * Config — `orgs.<slug>.connector_confirm` in the plugin config:
 *   enabled  boolean, default false. Off = conn.invoke behaves exactly as
 *            before (no card, no gate). Only the effect log line is added.
 *   scope    "all" | { connectors: [{ app, connectionId? }] }. `app` matches
 *            the connection's slug or applicationId; `connectionId`, when
 *            given, narrows the entry to that one connection.
 *   requested_by / date / ticket — record only, never matched.
 *
 * enabled + in scope: a read runs directly; a write / outbound_message needs a
 * `confirmation` naming a `connector.write_confirm` card the requester answered
 * "确认执行" on, or — for a request that came from an external IM — an
 * external confirmation bound to a record conn.confirm_prepare created
 * (`connector.write_confirm_external`: the same digests, windows and single
 * use as a card). The reply must be the requester's LATEST message in that
 * chat after the prepare, read from C4: only the <current-message> text (no
 * context / quoted blocks), EXACTLY equal to `text`, sent by the same sender
 * as the request message (the "<sender> said:" name the IM component wrote —
 * a platform id on wechat, a display or user name on lark / feishu / wecom /
 * telegram / whatsapp / dingtalk), in the same chat AND thread. Only messages
 * the IM component delivered to the Agent are seen: in a mention-only group
 * an un-mentioned 「先别动」 never reaches C4 and cannot override. The
 * external path stays Agent-attested: two members with the same display name
 * are not told apart, and the plugin cannot prove a human typed the reply.
 *
 * This whole gate is a guardrail within the Agent's own trust scope, not a
 * hard security boundary: the Agent can edit pending-questions.json, writes
 * the card text and supplies askedOf / requesterMemberId. It protects against
 * mistakes and injected instructions, not against a compromised Agent.
 *
 * A web confirmation card has no tap deadline (OPENM-1668): it can be
 * answered for as long as the platform keeps it clickable (30 days). Its
 * actions' original params are stored locally by digest at prepare time
 * (confirm-params.js) and handed back after the tap by conn.confirm_actions.
 * A card tapped more than 30 minutes after it was sent (CONFIRM_CARD_STALE_MS)
 * is stale: its actions are not released (`stale_reconfirm_required`), and
 * the Agent asks again with a re-confirmation card (继续执行 / 取消) built
 * from the same params. Once validly tapped, the confirmed actions run within
 * 30 minutes of the tap (CONFIRM_EXEC_WINDOW_MS, measured from the
 * receipt-sourced answer time, else `execution_window_expired`).
 *
 * An external-IM text confirmation keeps its 30-minute rule: the reply must
 * come within CONNECTOR_CONFIRM_TTL_MS of the prepare (else `expired`).
 *
 * Fail closed: an enabled config with a malformed scope gates EVERYTHING (as
 * "all") and warns; it never silently passes.
 *
 * Irreversible actions (OPENM-1364): an action whose catalog description
 * carries the `[IRREVERSIBLE]` marker ALWAYS needs a confirmation, whatever
 * the switch and scope say (off, out of scope, or loosened by
 * conn.confirm_config) and whatever its effect classification (a mislabelled
 * method must not let it through). Only the catalog can say so: the marker
 * is read from the direct catalog entry conn.invoke resolves; proxy actions
 * carry no catalog description and keep the switch / scope rule. An action
 * whose request_spec prefetch lists a marked action, or a batch with a marked
 * item in this call, counts as irreversible too (irreversibleCall).
 *
 * The answer the gate trusts is the one the bridge wrote from the system-sent
 * interaction receipt (`outcome.source === "receipt"`), never anything the
 * agent passed to comm.answered.
 */

import {
  CONNECTOR_CONFIRM_KIND, CONNECTOR_CONFIRM_EXTERNAL_KIND, CONNECTOR_CONFIRM_TTL_MS, CONFIRM_CARD_STALE_MS, CONFIRM_EXEC_WINDOW_MS,
  PENDING_QUESTIONS_PATH, PENDING_QUESTIONS_MAX, askedOfList, memberIdKey, findPendingQuestion, mutatePendingQuestions, trimPendingQuestions,
} from './pending-question.js';
import { DIGEST_RE, parseSpec } from './conn-effect.js';
import { resolveActionDef } from './direct-exec.js';
import { formatLocalTime } from './local-time.js';
import { plainTextMarkdownProblem } from './card-text-markdown.js';
import crypto from 'node:crypto';

export { CONNECTOR_CONFIRM_KIND, CONNECTOR_CONFIRM_EXTERNAL_KIND, CONNECTOR_CONFIRM_TTL_MS, CONFIRM_CARD_STALE_MS, CONFIRM_EXEC_WINDOW_MS };

/**
 * The external IM channels an external confirmation may name (a whitelist:
 * Workspace, dashboard / web-console, shell, internal, scheduler, system,
 * webhooks and anything unknown are refused). These are the zylos IM
 * components that write `"<sender> said:"` inbound rows to C4.
 *
 * Not listed, so refused: slack (the component replies in a thread, so the
 * requester's reply usually lands in `thread:<request msg>` — another chat —
 * and its thread / group context sits inside <current-message>, so in the
 * normal flow the body does not equal the reply and it fails closed; untested
 * as a supported path), zalo-personal and imessage (untested). DingTalk
 * group rows resolve, but the component appends recent group context to the
 * body, so a group reply normally does not equal `text` and fails closed
 * (it can match when that history is empty, e.g. right after a component
 * restart); DingTalk DMs work.
 */
export const EXTERNAL_IM_CHANNELS = Object.freeze([
  'lark', 'feishu', 'telegram', 'wecom', 'wechat', 'whatsapp', 'whatsapp-business', 'discord', 'dingtalk',
  'zalo', 'line', 'ms-teams',
]);

/**
 * The fixed wording of the confirmation card in each interface language
 * (TikTok 7708 review: the main flow must be in the seller's language). The
 * Agent passes the language of the requester's message that asked for the
 * write to conn.confirm_prepare as `lang` (required for a new card; a
 * re-confirmation without it keeps the original card's); an unknown one falls
 * back to the original card's, else the interface language, else Chinese.
 * Display text only: the gate decides by the chosen option's index / id
 * (index 0 confirms), never by its text.
 */
const CONFIRM_TEXTS = Object.freeze({
  zh: {
    question: '是否执行以上操作？', confirm: '确认执行', cancel: '取消', proceed: '继续执行',
    reconfirm: (when) => `这张卡发出已超过 30 分钟（发出时间 ${when}），是否仍按以下内容执行？`,
    again: '再次确认：', operator: '操作人：', mismatch: '参数和你确认的不一致，需要重新确认',
  },
  en: {
    question: 'Run the actions above?', confirm: 'Confirm', cancel: 'Cancel', proceed: 'Continue',
    reconfirm: 'Sent more than 30 minutes ago. Still run the actions below?', sent: (when) => `Sent: ${when}`,
    again: 'Confirm again: ', operator: 'Operator: ', mismatch: 'The parameters differ from what you confirmed, so please confirm again.',
  },
  id: {
    question: 'Jalankan tindakan di atas?', confirm: 'Konfirmasi', cancel: 'Batal', proceed: 'Lanjutkan',
    reconfirm: 'Dikirim lebih dari 30 menit lalu. Tetap jalankan tindakan berikut?', sent: (when) => `Dikirim: ${when}`,
    again: 'Konfirmasi ulang: ', operator: 'Pelaksana: ', mismatch: 'Parameter berbeda dari yang Anda konfirmasi, harap konfirmasi ulang.',
  },
  vi: {
    question: 'Thực hiện các thao tác trên?', confirm: 'Xác nhận', cancel: 'Hủy', proceed: 'Tiếp tục',
    reconfirm: 'Đã gửi hơn 30 phút trước. Vẫn thực hiện các thao tác dưới đây?', sent: (when) => `Gửi lúc: ${when}`,
    again: 'Xác nhận lại: ', operator: 'Người thực hiện: ', mismatch: 'Tham số khác với nội dung bạn đã xác nhận, vui lòng xác nhận lại.',
  },
  th: {
    question: 'ดำเนินการตามรายการข้างต้นหรือไม่?', confirm: 'ยืนยัน', cancel: 'ยกเลิก', proceed: 'ดำเนินการต่อ',
    reconfirm: 'ส่งมาเกิน 30 นาทีแล้ว ยังต้องการดำเนินการตามรายการด้านล่างหรือไม่?', sent: (when) => `ส่งเมื่อ: ${when}`,
    again: 'ยืนยันอีกครั้ง: ', operator: 'ผู้ดำเนินการ: ', mismatch: 'พารามิเตอร์ไม่ตรงกับที่คุณยืนยันไว้ กรุณายืนยันอีกครั้ง',
  },
  de: {
    question: 'Die obigen Aktionen ausführen?', confirm: 'Ausführen', cancel: 'Abbrechen', proceed: 'Fortfahren',
    reconfirm: 'Vor über 30 Minuten gesendet. Die folgenden Aktionen trotzdem ausführen?', sent: (when) => `Gesendet: ${when}`,
    again: 'Erneut bestätigen: ', operator: 'Ausgeführt von: ', mismatch: 'Die Parameter weichen von Ihrer Bestätigung ab. Bitte bestätigen Sie erneut.',
  },
  fr: {
    question: 'Exécuter les actions ci-dessus ?', confirm: 'Confirmer', cancel: 'Annuler', proceed: 'Continuer',
    reconfirm: 'Envoyée il y a plus de 30 min. Exécuter quand même les actions ci-dessous ?', sent: (when) => `Envoi : ${when}`,
    again: 'Confirmer à nouveau : ', operator: 'Opérateur : ', mismatch: 'Les paramètres diffèrent de ce que vous avez confirmé. Veuillez confirmer à nouveau.',
  },
  nl: {
    question: 'De bovenstaande acties uitvoeren?', confirm: 'Bevestigen', cancel: 'Annuleren', proceed: 'Doorgaan',
    reconfirm: 'Meer dan 30 minuten geleden verzonden. Onderstaande acties toch uitvoeren?', sent: (when) => `Verzonden: ${when}`,
    again: 'Opnieuw bevestigen: ', operator: 'Uitgevoerd door: ', mismatch: 'De parameters wijken af van wat u hebt bevestigd. Bevestig opnieuw.',
  },
  es: {
    question: '¿Ejecutar las acciones anteriores?', confirm: 'Confirmar', cancel: 'Cancelar', proceed: 'Continuar',
    reconfirm: 'Enviada hace más de 30 minutos. ¿Ejecutar igualmente las acciones siguientes?', sent: (when) => `Envío: ${when}`,
    again: 'Confirmar de nuevo: ', operator: 'Operador: ', mismatch: 'Los parámetros no coinciden con lo que confirmaste. Vuelve a confirmar.',
  },
  it: {
    question: 'Eseguire le azioni sopra indicate?', confirm: 'Conferma', cancel: 'Annulla', proceed: 'Continua',
    reconfirm: 'Inviata più di 30 minuti fa. Eseguire comunque le azioni seguenti?', sent: (when) => `Invio: ${when}`,
    again: 'Conferma di nuovo: ', operator: 'Operatore: ', mismatch: 'I parametri non corrispondono a quanto hai confermato. Conferma di nuovo.',
  },
  'pt-PT': {
    question: 'Executar as ações acima?', confirm: 'Confirmar', cancel: 'Cancelar', proceed: 'Continuar',
    reconfirm: 'Enviado há mais de 30 minutos. Executar mesmo assim as ações abaixo?', sent: (when) => `Envio: ${when}`,
    again: 'Confirmar novamente: ', operator: 'Operador: ', mismatch: 'Os parâmetros não correspondem ao que confirmou. Confirme novamente.',
  },
  'pt-BR': {
    question: 'Executar as ações acima?', confirm: 'Confirmar', cancel: 'Cancelar', proceed: 'Continuar',
    reconfirm: 'Enviado há mais de 30 minutos. Executar mesmo assim as ações abaixo?', sent: (when) => `Envio: ${when}`,
    again: 'Confirmar novamente: ', operator: 'Operador: ', mismatch: 'Os parâmetros não correspondem ao que você confirmou. Confirme novamente.',
  },
  pl: {
    question: 'Wykonać powyższe działania?', confirm: 'Potwierdź', cancel: 'Anuluj', proceed: 'Kontynuuj',
    reconfirm: 'Wysłano ponad 30 minut temu. Czy mimo to wykonać poniższe działania?', sent: (when) => `Wysłano: ${when}`,
    again: 'Potwierdź ponownie: ', operator: 'Wykonawca: ', mismatch: 'Parametry różnią się od potwierdzonych. Potwierdź ponownie.',
  },
  cs: {
    question: 'Provést výše uvedené akce?', confirm: 'Potvrdit', cancel: 'Zrušit', proceed: 'Pokračovat',
    reconfirm: 'Odesláno před více než 30 minutami. Přesto provést níže uvedené akce?', sent: (when) => `Odesláno: ${when}`,
    again: 'Potvrďte znovu: ', operator: 'Provádí: ', mismatch: 'Parametry se liší od toho, co jste potvrdili. Potvrďte prosím znovu.',
  },
  hu: {
    question: 'Végrehajtja a fenti műveleteket?', confirm: 'Végrehajtás', cancel: 'Mégse', proceed: 'Folytatás',
    reconfirm: 'Több mint 30 perce küldték. Mégis végrehajtja az alábbi műveleteket?', sent: (when) => `Elküldve: ${when}`,
    again: 'Újbóli megerősítés: ', operator: 'Végrehajtó: ', mismatch: 'A paraméterek eltérnek attól, amit jóváhagyott. Kérjük, erősítse meg újra.',
  },
  el: {
    question: 'Εκτέλεση των παραπάνω ενεργειών;', confirm: 'Επιβεβαίωση', cancel: 'Ακύρωση', proceed: 'Συνέχεια',
    reconfirm: 'Στάλθηκε πριν από πάνω από 30 λεπτά. Να εκτελεστούν οι παρακάτω ενέργειες;', sent: (when) => `Αποστολή: ${when}`,
    again: 'Επιβεβαίωση ξανά: ', operator: 'Χειριστής: ', mismatch: 'Οι παράμετροι διαφέρουν από αυτές που επιβεβαιώσατε. Επιβεβαιώστε ξανά.',
  },
  ja: {
    question: '上記の操作を実行しますか？', confirm: '実行する', cancel: 'キャンセル', proceed: '続行する',
    reconfirm: 'このカードは送信から 30 分以上経過しています。以下の内容で実行しますか？', sent: (when) => `送信日時：${when}`,
    again: '再確認：', operator: '操作者：', mismatch: 'パラメータが確認した内容と一致しません。もう一度確認してください。',
  },
});

/** The card's default language: Chinese, the wording every card had before `lang`. */
export const CONFIRM_DEFAULT_LANG = 'zh';
/** The languages the card's fixed wording is available in. */
export const CONFIRM_LANGS = Object.freeze(Object.keys(CONFIRM_TEXTS));

/**
 * The card language for a requested `lang` (a BCP 47-ish tag such as en,
 * en-US, pt_BR, zh-Hans), or null when it is not one of CONFIRM_LANGS.
 * A bare `pt` is European Portuguese.
 */
export function confirmLang(lang) {
  if (typeof lang !== 'string') return null;
  const tag = lang.trim().replace(/_/g, '-').toLowerCase();
  if (!tag) return null;
  const exact = CONFIRM_LANGS.find((l) => l.toLowerCase() === tag);
  if (exact) return exact;
  const base = tag.split('-')[0];
  if (base === 'pt') return tag === 'pt-br' ? 'pt-BR' : 'pt-PT';
  return CONFIRM_LANGS.includes(base) ? base : null;
}

/** The fixed wording for `lang`, falling back to Chinese. */
export function confirmTexts(lang) {
  return CONFIRM_TEXTS[confirmLang(lang) || CONFIRM_DEFAULT_LANG];
}

/** The two options of a confirmation card, in this order: index 0 confirms (Chinese; see confirmTexts). */
export const CONFIRM_OPTIONS = Object.freeze([CONFIRM_TEXTS.zh.confirm, CONFIRM_TEXTS.zh.cancel]);
/**
 * The options of a re-confirmation card (OPENM-1668 Q4: a card tapped more
 * than 30 minutes after it was sent is asked again). Same mechanism, same
 * order: index 0 confirms.
 */
export const RECONFIRM_OPTIONS = Object.freeze([CONFIRM_TEXTS.zh.proceed, CONFIRM_TEXTS.zh.cancel]);
export const CONFIRM_OPTION_INDEX = 0;

/**
 * Every option pair a card may carry: [confirm, cancel] and [continue, cancel]
 * in each language, with the option key each position may carry.
 */
const CONFIRM_OPTION_SETS = Object.freeze(Object.values(CONFIRM_TEXTS)
  .flatMap((t) => [
    { labels: [t.confirm, t.cancel], keys: ['confirm', 'cancel'] },
    { labels: [t.proceed, t.cancel], keys: ['proceed', 'cancel'] },
  ]));

/**
 * The confirmation card is a one-question form (OPENM-1667) whose
 * `answerers` is the requester alone. The platform refuses a submit by any
 * other member and disables the card for them with 「仅指定作答人可操作」, so in a group a bystander can no longer close the
 * card. A quick-reply card (`options`) has no answerers: its first click by
 * anyone settled it, the gate refused that answer, and the requester could
 * never confirm. In a DM the answerers are dropped (one human to answer).
 *
 * The question's key and its fixed settings; its label is free text.
 */
export const CONFIRM_FIELD_KEY = 'confirm';

// cws-comm caps a form field label at 80 characters (description 200, option
// 64). Chinese keeps its one-line question with the send time, as before;
// the other languages ask a shorter question and put the send time in the
// field's description, so no label goes over the cap.
function reconfirmField(sentAt, lang) {
  const when = formatLocalTime(sentAt) || String(sentAt || '');
  const t = confirmTexts(lang);
  return typeof t.reconfirm === 'function'
    ? { label: t.reconfirm(when) }
    : { label: t.reconfirm, description: t.sent(when) };
}

/** cws-comm card_form.go limits (runes) the card's fixed wording must fit. */
export const CARD_FORM_LIMITS = Object.freeze({ fieldLabel: 80, fieldDescription: 200, optionLabel: 64 });

/**
 * The option keys of a confirmation card (OPENM-1668 #7): index 0 is
 * `confirm` (`proceed` on a re-confirmation card), index 1 `cancel`. They
 * only name the options for the platform and the client; an answer is still
 * read by its position (index 0 confirms), never by its key or label.
 */
export const CONFIRM_OPTION_KEYS = Object.freeze({ confirm: 'confirm', proceed: 'proceed', cancel: 'cancel' });

/** cws-comm caps a card title at 200 code points (card.go CardMaxTitleRunes). */
export const CARD_TITLE_MAX = 200;

/**
 * A pending confirmation card keeps its body (blocks) and summary when their
 * JSON is at most this many UTF-8 bytes, so a re-confirmation card can repeat
 * it verbatim (OPENM-1668 #6). It is cws-comm's limit for a whole card body
 * (card.go CardMaxBodyBytes, 64 KB), so every card the platform accepted is
 * kept: a re-confirmation card never drops a body the requester was shown
 * (e.g. the quoted text of an email). A larger body (which the platform
 * would have refused anyway) is not stored and the record says
 * `bodyOmitted: "too_large"`; the re-confirmation card then lists the
 * actions' summaries instead.
 */
export const CONFIRM_CARD_BODY_MAX_BYTES = 64 * 1024;

const AGAIN_PREFIXES = Object.freeze([...new Set(Object.values(CONFIRM_TEXTS).map((t) => t.again))]);

/**
 * The title of a re-confirmation card: the card language's 「再次确认：」 prefix
 * plus the original title, with a leading 「确认」 (and an earlier re-confirm
 * prefix, when a re-confirmation card is itself tapped late) taken off, cut
 * to the platform's title cap.
 */
export function reconfirmTitle(originalTitle, lang) {
  const t = confirmTexts(lang);
  let rest = typeof originalTitle === 'string' ? originalTitle.trim() : '';
  for (let changed = true; changed;) {
    changed = false;
    for (const p of AGAIN_PREFIXES) {
      if (rest.startsWith(p.trim())) { rest = rest.slice(p.trim().length).trim(); changed = true; }
    }
    if (rest.startsWith('确认')) { rest = rest.slice(2).replace(/^[\s:：]+/u, ''); changed = true; }
  }
  const title = rest ? `${t.again}${rest}` : t.again.replace(/[\s:：]+$/u, '');
  return [...title].slice(0, CARD_TITLE_MAX).join('');
}

/**
 * The body of a re-confirmation card for an original card recorded before its
 * body was kept (or whose body was too large to keep): one block per action
 * summary, a markdown block when the summary carries Markdown (a text block
 * with Markdown is refused).
 */
export function reconfirmFallbackBlocks(metaActions) {
  return (Array.isArray(metaActions) ? metaActions : [])
    .map((a) => (typeof a?.summary === 'string' ? a.summary.trim() : ''))
    .filter(Boolean)
    .map((text) => (plainTextMarkdownProblem(undefined, [{ type: 'text', text }]) ? { type: 'markdown', text } : { type: 'text', text }));
}

/**
 * The body a re-confirmation card of `original` (the pending record of the
 * stale card) must carry: its stored blocks, else the fallback built from its
 * meta.actions. `stored` says which; without the stored body, `reason` says
 * why: `too_large` (over CONFIRM_CARD_BODY_MAX_BYTES, not kept),
 * `empty_body` (the original card had no blocks) or `older_version` (sent
 * before bodies were kept).
 */
export function reconfirmBody(original) {
  const summary = typeof original?.summary === 'string' && original.summary ? original.summary : undefined;
  if (Array.isArray(original?.blocks) && original.blocks.length) {
    return { blocks: original.blocks, summary, stored: true };
  }
  const reason = original?.bodyOmitted === 'too_large' ? 'too_large' : Array.isArray(original?.blocks) ? 'empty_body' : 'older_version';
  return { blocks: reconfirmFallbackBlocks(original?.meta?.actions), summary, stored: false, reason };
}

/** What the re-confirmation instruction says when the original body is not repeated (reconfirmBody `reason`). */
export const RECONFIRM_FALLBACK_TEXT = Object.freeze({
  too_large: `The original card's body was larger than ${CONFIRM_CARD_BODY_MAX_BYTES / 1024} KB, so it was not kept: the blocks list the actions' summaries instead; send them as they are.`,
  empty_body: 'The original card had no body, so the blocks list the actions\' summaries; send them as they are.',
  older_version: 'The original card was sent before its body was kept, so the blocks list the actions\' summaries instead; send them as they are.',
});

/**
 * What a pending record keeps of a connector.write_confirm card's body (the
 * form request `form`), or only `bodyOmitted: "too_large"` when the body is
 * over CONFIRM_CARD_BODY_MAX_BYTES.
 */
export function confirmCardBodyRecord(form) {
  const blocks = Array.isArray(form?.blocks) ? form.blocks : [];
  const body = { blocks, ...(typeof form?.summary === 'string' ? { summary: form.summary } : {}) };
  return Buffer.byteLength(JSON.stringify(body), 'utf8') <= CONFIRM_CARD_BODY_MAX_BYTES ? body : { bodyOmitted: 'too_large' };
}

/**
 * The card conn.confirm_prepare returns for the Agent to send unchanged
 * (plus a title and blocks; the summary keeps `operatorLine`, which it is
 * prefilled with, and may add text after it). `reconfirm: {sentAt, card,
 * title, summary, blocks}` builds the re-confirmation card for a stale tap
 * (OPENM-1668): the question names the original card's send time, the
 * options are 继续执行 / 取消, and the title, summary and blocks are the
 * original card's (title prefixed 「再次确认：」), to be sent verbatim;
 * meta.reconfirmOf names the original card so the send can check the blocks.
 */
export function confirmCardTemplate(requesterMemberId, metaActions, { reconfirm, operatorLine, lang } = {}) {
  const t = confirmTexts(lang);
  const cardLang = confirmLang(lang);
  const summary = reconfirm && typeof reconfirm.summary === 'string' && reconfirm.summary ? reconfirm.summary : operatorLine;
  return {
    kind: CONNECTOR_CONFIRM_KIND,
    ...(reconfirm ? { title: reconfirmTitle(reconfirm.title, lang) } : {}),
    ...(summary ? { summary } : {}),
    ...(reconfirm ? { blocks: reconfirm.blocks } : {}),
    askedOf: requesterMemberId,
    answerers: [requesterMemberId],
    fields: [{
      key: CONFIRM_FIELD_KEY,
      ...(reconfirm ? reconfirmField(reconfirm.sentAt, lang) : { label: t.question }),
      required: true,
      allow_other: false,
      options: reconfirm
        ? [{ key: CONFIRM_OPTION_KEYS.proceed, label: t.proceed }, { key: CONFIRM_OPTION_KEYS.cancel, label: t.cancel }]
        : [{ key: CONFIRM_OPTION_KEYS.confirm, label: t.confirm }, { key: CONFIRM_OPTION_KEYS.cancel, label: t.cancel }],
    }],
    // meta.lang: the card's language, so later messages about it (digest
    // mismatch, re-confirmation) use the same one.
    meta: {
      actions: metaActions,
      ...(cardLang ? { lang: cardLang } : {}),
      ...(reconfirm && reconfirm.card != null ? { reconfirmOf: String(reconfirm.card) } : {}),
    },
  };
}

/**
 * Who performs the confirmed actions, as conn.confirm_prepare returns it for
 * the card's summary (the receipt after execution names the operator too):
 * the requester's display name, or their member id when it is unknown.
 */
export function confirmOperator(requesterMemberId, name, lang) {
  const id = String(requesterMemberId || '');
  const clean = operatorNameText(name);
  const shown = clean || id;
  return { member_id: id, name: shown, line: `${confirmTexts(lang).operator}${shown}` };
}

/** The marker every connector.write_confirm card summary must carry (Chinese; any language's marker is accepted). */
export const CONFIRM_OPERATOR_PREFIX = CONFIRM_TEXTS.zh.operator;
const CONFIRM_OPERATOR_PREFIXES = Object.freeze([...new Set(Object.values(CONFIRM_TEXTS).map((t) => t.operator))]);
const OPERATOR_NAME_MAX = 64;

// A display name goes into the agent's instruction and the card summary: drop
// control / line-separator characters, collapse whitespace and cap the length
// so a name cannot change the instruction's structure.
function operatorNameText(name) {
  if (typeof name !== 'string') return '';
  const flat = name.replace(/[\p{Cc}\u2028\u2029]/gu, ' ').replace(/\s+/g, ' ').trim();
  return [...flat].slice(0, OPERATOR_NAME_MAX).join('');
}

/** What the agent tells the user when a card's parameters no longer match. */
export const DIGEST_MISMATCH_USER_TEXT = CONFIRM_TEXTS.zh.mismatch;

// ---------------------------------------------------------------------------
//  Config: switch + scope
// ---------------------------------------------------------------------------

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

/**
 * Validate a scope value. Returns { ok: true, scope } with the normalized
 * scope, or { ok: false, error }.
 */
export function validateScope(scope) {
  if (scope === 'all') return { ok: true, scope: 'all' };
  if (!isObj(scope)) return { ok: false, error: 'scope must be "all" or {"connectors":[{"app":"…","connectionId?":"…"}]}' };
  const extra = Object.keys(scope).filter((k) => k !== 'connectors');
  if (extra.length) return { ok: false, error: `scope has unknown key(s): ${extra.join(', ')} (only "connectors")` };
  const list = scope.connectors;
  if (!Array.isArray(list) || list.length === 0) return { ok: false, error: 'scope.connectors must be a non-empty array' };
  const connectors = [];
  for (let i = 0; i < list.length; i += 1) {
    const c = list[i];
    if (!isObj(c)) return { ok: false, error: `scope.connectors[${i}] must be an object` };
    const unknown = Object.keys(c).filter((k) => k !== 'app' && k !== 'connectionId');
    if (unknown.length) return { ok: false, error: `scope.connectors[${i}] has unknown key(s): ${unknown.join(', ')} (only "app", "connectionId")` };
    if (!nonEmptyString(c.app)) return { ok: false, error: `scope.connectors[${i}].app is required (slug or applicationId)` };
    if (c.connectionId !== undefined && !nonEmptyString(c.connectionId)) {
      return { ok: false, error: `scope.connectors[${i}].connectionId must be a non-empty string when given` };
    }
    connectors.push(c.connectionId !== undefined ? { app: c.app.trim(), connectionId: c.connectionId.trim() } : { app: c.app.trim() });
  }
  return { ok: true, scope: { connectors } };
}

/**
 * The effective policy of one org's `connector_confirm` block.
 * @returns {{enabled: boolean, scope: ("all"|{connectors: object[]}), warning: (string|null)}}
 */
export function resolveConfirmPolicy(cfg) {
  if (cfg === undefined || cfg === null) return { enabled: false, scope: null, warning: null };
  if (!isObj(cfg)) {
    return { enabled: true, scope: 'all', warning: 'connector_confirm is not an object; treated as enabled with scope "all"' };
  }
  const warnings = [];
  let enabled;
  if (cfg.enabled === undefined || cfg.enabled === false) enabled = false;
  else if (cfg.enabled === true) enabled = true;
  else {
    // Not a boolean: someone meant to set it. Fail closed rather than guess "off".
    enabled = true;
    warnings.push(`connector_confirm.enabled must be true/false, got ${JSON.stringify(cfg.enabled)}; treated as enabled`);
  }
  if (!enabled) return { enabled: false, scope: null, warning: null };
  const v = validateScope(cfg.scope);
  if (!v.ok) {
    warnings.push(`connector_confirm.scope is malformed (${v.error}); treated as "all" — every connector write needs confirmation until it is fixed`);
    return { enabled: true, scope: 'all', warning: warnings.join('; ') };
  }
  return { enabled: true, scope: v.scope, warning: warnings.length ? warnings.join('; ') : null };
}

/** Whether a call's connection is covered by an enabled policy's scope. */
export function inScope(policy, { slug, applicationId, connectionId } = {}) {
  if (!policy?.enabled) return false;
  if (policy.scope === 'all') return true;
  const ids = new Set([slug, applicationId].filter(nonEmptyString).map(String));
  for (const c of policy.scope?.connectors || []) {
    if (!ids.has(c.app)) continue;
    if (c.connectionId && c.connectionId !== String(connectionId || '')) continue;
    return true;
  }
  return false;
}

/**
 * Does changing the effective policy `prev` → `next` (both from
 * resolveConfirmPolicy) un-gate anything that was gated? Any previously
 * gated (app, connectionId) that `next` would no longer gate is loosening:
 *   on → off                          reason "disabled"
 *   "all" → a list                    reason "scope_all_to_list"
 *   a list entry not covered by next  reason "scope_narrowed" (removed = those entries)
 * Coverage is by literal app / connectionId string: {app} covers every
 * connection of that app, {app, connectionId} only that connection. A change
 * that also adds something (a swap) is still loosening. A malformed stored
 * scope resolves to "all", so replacing it with a list is loosening.
 * @returns {{loosening: boolean, reason: string|null, removed: object[]}}
 */
export function confirmPolicyLoosening(prev, next) {
  const none = { loosening: false, reason: null, removed: [] };
  if (!prev?.enabled) return none;
  if (!next?.enabled) return { loosening: true, reason: 'disabled', removed: [] };
  if (next.scope === 'all') return none;
  if (prev.scope === 'all') return { loosening: true, reason: 'scope_all_to_list', removed: [] };
  const nextList = next.scope?.connectors || [];
  const removed = (prev.scope?.connectors || []).filter((e) => !nextList.some(
    (n) => n.app === e.app && (!n.connectionId || n.connectionId === e.connectionId),
  ));
  return removed.length ? { loosening: true, reason: 'scope_narrowed', removed } : none;
}

/** Plain-words description of an effective policy, { zh, en }. */
export function describeConfirmPolicy(policy) {
  if (!policy?.enabled) return { zh: '关闭（连接器写操作不需要确认）', en: 'off (connector write actions need no confirmation)' };
  if (policy.scope === 'all') return { zh: '开启，范围：全部连接器', en: 'on, scope: all connectors' };
  const list = policy.scope?.connectors || [];
  return {
    zh: `开启，范围：${list.map((c) => (c.connectionId ? `${c.app}（连接 ${c.connectionId}）` : `${c.app}（全部连接）`)).join('、')}`,
    en: `on, scope: ${list.map((c) => (c.connectionId ? `${c.app} (connection ${c.connectionId})` : `${c.app} (all connections)`)).join(', ')}`,
  };
}

/** The catalog description marker of an action that cannot be undone. */
export const IRREVERSIBLE_MARKER = '[IRREVERSIBLE]';

/**
 * Whether a catalog action entry is marked irreversible: its description
 * contains `[IRREVERSIBLE]` (any case). The catalog has no structured flag
 * for this; the description marker is the connector seeds' convention
 * (e.g. "[WRITE] [IRREVERSIBLE] Cancel an order …").
 */
export function isIrreversibleAction(actionDef) {
  return isObj(actionDef) && typeof actionDef.description === 'string'
    && actionDef.description.toUpperCase().includes(IRREVERSIBLE_MARKER);
}

/** The catalog entry with exactly this "toolkit/action" (how prefetch and batch items resolve). */
function exactActionDef(catalog, name) {
  if (typeof name !== 'string' || !name) return null;
  const def = resolveActionDef(catalog, name);
  return def && `${def.toolkit}/${def.action}` === name ? def : null;
}

/** Nesting cap for irreversibleCall: deeper levels cannot run (see below) and a cycle stops here. */
const IRREVERSIBLE_DEPTH = 3;

/**
 * Whether THIS call of a direct action is irreversible, i.e. whether anything
 * it can send is marked [IRREVERSIBLE] in the catalog:
 *   - the action itself;
 *   - any `request_spec.prefetch[].action` — every listed step counts, its
 *     `when` is ignored (it may run). The steps are GETs sent BEFORE the
 *     action, so a marked one would run with no card otherwise;
 *   - for a batch (`request_spec.batch`), any item in
 *     `params[batch.items_param]` — the whole batch then needs the card.
 * Prefetch steps and batch items resolve exactly as their senders do: the
 * same catalog, exact "toolkit/action" (runPrefetch / sendBatch). Each
 * resolved entry is checked the same way (its own prefetch / batch), although
 * today neither can nest: a prefetch target and a batch item must not carry a
 * request_spec, and a batch spec cannot carry a prefetch (spec validation and
 * the senders refuse it, 4xx). Entries that do not resolve are not counted:
 * their sender refuses them (400 / 422) before they are sent.
 */
export function irreversibleCall({ actionDef, params, catalog } = {}, depth = 0) {
  if (!isObj(actionDef)) return false;
  if (isIrreversibleAction(actionDef)) return true;
  if (depth >= IRREVERSIBLE_DEPTH) return false;
  const spec = parseSpec(actionDef.request_spec);
  if (!isObj(spec)) return false;
  const nested = (name, p) => irreversibleCall({ actionDef: exactActionDef(catalog, name), params: p, catalog }, depth + 1);
  if (Array.isArray(spec.prefetch) && spec.prefetch.some((step) => isObj(step) && nested(step.action, {}))) return true;
  const batch = spec.batch;
  if (!isObj(batch) || typeof batch.items_param !== 'string') return false;
  const items = isObj(params) ? params[batch.items_param] : undefined;
  if (!Array.isArray(items)) return false;
  return items.some((it) => isObj(it) && nested(it.action, isObj(it.params) ? it.params : {}));
}

/**
 * What the gate does with a classified call:
 *   off | out_of_scope | read  → run as today
 *   confirm                     → a confirmation is required
 * `irreversible` (isIrreversibleAction) → always confirm, before the switch,
 * the scope and the effect are looked at.
 */
export function gateDecision(policy, effect, call, { irreversible = false } = {}) {
  if (irreversible) return 'confirm';
  if (!policy?.enabled) return 'off';
  if (!inScope(policy, call)) return 'out_of_scope';
  if (effect === 'read') return 'read';
  return 'confirm';
}

// ---------------------------------------------------------------------------
//  Card shape
// ---------------------------------------------------------------------------

function optionLabel(o) {
  if (typeof o === 'string') return o;
  if (isObj(o)) return o.label ?? o.text;
  return undefined;
}

// An option's key, when it carries one (undefined for a string or a {label}).
function optionKey(o) {
  return isObj(o) ? o.key : undefined;
}

// Deep equality of JSON values, key order ignored (a card's blocks may be
// re-serialized with their keys in another order).
function sameJson(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined).sort();
    const kb = Object.keys(b).filter((k) => b[k] !== undefined).sort();
    return ka.length === kb.length && ka.every((k, i) => k === kb[i] && sameJson(a[k], b[k]));
  }
  return false;
}

/**
 * The shape problem of a `connector.write_confirm` card, or null when it is
 * well formed. `parsed` = { interactionType?, askedOf, meta, card }.
 *
 * It must be the form confirmCardTemplate builds: one required single-choice
 * question keyed `confirm`, options exactly 确认执行 / 取消 (or the same pair in
 * another CONFIRM_LANGS language, or a re-confirmation pair), no "other", and
 * `answerers` exactly [the requester] — so the platform lets only the
 * requester answer (OPENM-1667).
 */
export function confirmCardProblem({ interactionType, askedOf, meta, card } = {}, { findRecord = findPendingQuestion } = {}) {
  if (interactionType === 'choice' || card?.options !== undefined || card?.fields === undefined) {
    return 'must be a form card that only the requester can answer (`fields` + `answerers`), not a quick-reply card (`options`): '
      + 'in a group any member could close a quick-reply card. Copy `card` from conn.confirm_prepare unchanged (askedOf, answerers, fields, meta)';
  }
  const asked = Array.isArray(askedOf) && askedOf.length === 1 ? askedOf[0] : askedOf;
  if (typeof asked !== 'string' || !asked.trim()) {
    return 'askedOf must be ONE member id: the requester of this task, who alone can confirm';
  }
  const answerers = card.answerers;
  if (!Array.isArray(answerers) || answerers.length !== 1 || String(answerers[0]) !== asked) {
    return `answerers must be exactly ["${asked}"] (the requester, the same member as askedOf), so no one else can answer the card`;
  }
  if (card.group !== undefined) return 'must not carry `group`: a confirmation is one card';
  if (typeof card.summary !== 'string' || !CONFIRM_OPERATOR_PREFIXES.some((p) => card.summary.includes(p))) {
    return `summary must name the operator with the line conn.confirm_prepare returns in \`operator.line\` ("${CONFIRM_OPERATOR_PREFIX}<name>")`;
  }
  const fields = Array.isArray(card.fields) ? card.fields : [];
  const f = fields[0];
  if (fields.length !== 1 || !isObj(f) || f.key !== CONFIRM_FIELD_KEY) {
    return `fields must be exactly one question with key "${CONFIRM_FIELD_KEY}" — copy it from conn.confirm_prepare`;
  }
  if ((f.type !== undefined && f.type !== 'choice') || (f.selection_mode !== undefined && f.selection_mode !== 'single')
    || f.min_select !== undefined || f.max_select !== undefined) {
    return `fields[0] must be a single-choice question (no type / selection_mode / min_select / max_select changes)`;
  }
  if (f.required !== true || f.allow_other !== false) {
    return 'fields[0] must have required: true and allow_other: false';
  }
  const opts = Array.isArray(f.options) ? f.options : [];
  const sameOptions = ({ labels, keys }) => opts.length === labels.length
    && opts.every((o, i) => optionLabel(o) === labels[i] && (optionKey(o) === undefined || optionKey(o) === keys[i]));
  const optionSet = CONFIRM_OPTION_SETS.find(sameOptions);
  if (!optionSet) {
    return `fields[0].options must be exactly the two options conn.confirm_prepare returned, e.g. ${JSON.stringify(CONFIRM_OPTIONS)} (or ${JSON.stringify(RECONFIRM_OPTIONS)} on a re-confirmation card), in this order (index 0 confirms), keys "confirm" / "proceed" and "cancel" as returned — copy them unchanged`;
  }
  if (meta?.lang !== undefined && !CONFIRM_LANGS.includes(meta.lang)) {
    return `meta.lang must be one of ${JSON.stringify(CONFIRM_LANGS)} — copy meta from conn.confirm_prepare unchanged`;
  }
  const actions = meta?.actions;
  if (!Array.isArray(actions) || actions.length === 0) {
    return 'meta.actions must be a non-empty array — build it with conn.confirm_prepare and put it in unchanged';
  }
  for (let i = 0; i < actions.length; i += 1) {
    const a = actions[i];
    if (!isObj(a)) return `meta.actions[${i}] must be an object`;
    for (const k of ['app', 'action', 'connectionId', 'summary', 'digest']) {
      if (!nonEmptyString(a[k])) return `meta.actions[${i}].${k} is required — build meta.actions with conn.confirm_prepare`;
    }
    if (!DIGEST_RE.test(a.digest)) return `meta.actions[${i}].digest must be the "sha256:<hex>" value conn.confirm_prepare returned`;
  }
  // 继续执行 / 取消 belongs to a re-confirmation card only, and a
  // re-confirmation card only to it: either without the other is refused, so
  // the original-body check below cannot be skipped by leaving meta.reconfirmOf out.
  const reconfirmOptions = optionSet.keys[0] === CONFIRM_OPTION_KEYS.proceed;
  if (reconfirmOptions && meta?.reconfirmOf === undefined) {
    return 'the options 继续执行 / 取消 (proceed / cancel) are for a re-confirmation card only, which needs meta.reconfirmOf: '
      + 'run conn.confirm_prepare {"reconfirmOf":"<card id>"} and send the card it returns unchanged (or, for a new card, the options 确认执行 / 取消 it returns without reconfirmOf)';
  }
  if (meta?.reconfirmOf !== undefined) {
    if (!reconfirmOptions) {
      return `a re-confirmation card (meta.reconfirmOf) must carry the options ${JSON.stringify(RECONFIRM_OPTIONS)} (or the same in its language) conn.confirm_prepare returned — copy them unchanged`;
    }
    return reconfirmCardProblem(meta, card, findRecord);
  }
  return null;
}

/**
 * The fingerprint of a card action: which connection (which also fixes the
 * app), which action, which params (digest).
 */
export function confirmActionFingerprint(a) {
  return `${a?.connectionId}\u0000${a?.action}\u0000${a?.digest}`;
}

/**
 * Whether two meta.actions lists name the same actions, each as many times
 * (multiset equality of the fingerprints; order does not matter). No
 * de-duplication: the gate releases each entry once, so [A] and [A, A] differ
 * (a re-confirmation card must not let a write run twice). conn.confirm_prepare
 * {reconfirmOf} and the send check both use this, so a card prepare accepts
 * is never refused at send for its actions.
 */
export function sameConfirmActions(a, b) {
  const fp = (list) => (Array.isArray(list) ? list : []).map(confirmActionFingerprint).sort();
  const x = fp(a);
  const y = fp(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/**
 * A re-confirmation card (meta.reconfirmOf) asks about the original card's
 * actions with the original card's body (OPENM-1668 #6). Everything it shows
 * is computed from the original's record, so all of it must be exactly what
 * conn.confirm_prepare returned:
 *   - meta.actions: the same set of actions (connection, action, params digest);
 *   - title: reconfirmTitle(original title, meta.lang);
 *   - summary: the original card's stored summary (when it was not stored,
 *     the operator-line check above applies);
 *   - blocks: the original card's stored blocks, or for an original without
 *     them, the blocks built from its actions.
 */
function reconfirmCardProblem(meta, card, findRecord) {
  const reconfirmOf = meta.reconfirmOf;
  if ((typeof reconfirmOf !== 'string' && typeof reconfirmOf !== 'number') || String(reconfirmOf).trim() === '') {
    return 'meta.reconfirmOf must be the original card\'s message id — copy meta from conn.confirm_prepare unchanged';
  }
  const original = findRecord(String(reconfirmOf));
  if (!original || original.kind !== CONNECTOR_CONFIRM_KIND) {
    return `meta.reconfirmOf: no local record of confirmation card ${reconfirmOf} — run conn.confirm_prepare again and send the card it returns`;
  }
  if (!sameConfirmActions(original.meta?.actions, meta.actions)) {
    return `meta.actions must be the actions of card ${reconfirmOf}, each exactly once as on that card (same connections, actions and params digests) — copy meta from conn.confirm_prepare {"reconfirmOf":"${reconfirmOf}"} unchanged`;
  }
  const keep = 'send title, summary and blocks exactly as conn.confirm_prepare returned them — do not add, drop or change anything, and do not re-read the current state into the card';
  const title = reconfirmTitle(original.title, meta.lang);
  if (card.title !== title) {
    return `title must be exactly ${JSON.stringify(title)} (the original card's title as a re-confirmation): ${keep}`;
  }
  const body = reconfirmBody(original);
  if (body.summary !== undefined && card.summary !== body.summary) {
    return `summary must be exactly the original card's summary conn.confirm_prepare returned: ${keep}`;
  }
  const blocks = card.blocks !== undefined ? card.blocks : (typeof card.text === 'string' ? [{ type: 'text', text: card.text }] : []);
  if (!sameJson(blocks, body.blocks)) {
    return `blocks must be exactly the blocks conn.confirm_prepare returned for this re-confirmation card (the original card's body): ${keep}`;
  }
  return null;
}

// ---------------------------------------------------------------------------
//  Gate errors
// ---------------------------------------------------------------------------

const REQUIRED_HINT = 'This action changes data or sends a message outside (effect=%EFFECT%). Nothing was sent. '
  + 'Run conn.confirm_prepare for the action(s) with requesterMemberId and lang (the language of the requester\'s message that asked for this write), send ONE confirmation card copied from its `card` (kind=connector.write_confirm, '
  + `askedOf and answerers = the requester, the one question with options ${JSON.stringify(CONFIRM_OPTIONS)}, meta.actions), end the turn, and after the requester `
  + 'submits the first option (确认执行, or the same in the card\'s language) retry with confirmation=<card message id>. 先用 conn.confirm_prepare（带 requesterMemberId 和 lang＝发起这次写操作的那条消息的语言）生成确认卡，原样发给发起人（仅发起人可作答），发起人选「确认执行」并提交后带 confirmation=<卡编号> 重试。';

export const GATE_HINTS = Object.freeze({
  card_not_found: 'No local record of this confirmation card (not sent by this Agent, cleared, or pushed out). Send a new card. 找不到这张确认卡，请重新发卡确认。',
  wrong_kind: 'This card is not a connector write confirmation card and cannot authorize a connector write. 这张卡不是连接器写操作确认卡，不能用来授权。',
  not_answered: 'The requester has not confirmed yet. End the turn and wait for the interaction receipt; do not poll. 发起人还没确认，等回执唤醒后再调用，不要轮询。',
  not_confirmed: 'The requester chose cancel (取消 / Cancel / …). Do not execute; tell them it was cancelled (已取消（未确认）). 发起人选择了取消：不执行。',
  answerer_not_asked: 'The card was answered by someone other than the requester it was asked of; that does not count. If the card is still open, ask the requester to answer it; if it was closed by that answer (only an older quick-reply card can be), run conn.confirm_prepare again and send a new card. 作答的不是发起人，不算数；若卡片已因此关闭，请重新 conn.confirm_prepare 并发新卡。',
  not_requester: 'The card was asked of a different member than this task\'s requester. Send a new card asked of the requester. 确认卡的确认人不是本次任务的发起人，请给发起人重新发卡。',
  expired: 'The external-IM confirmation expired (the requester did not reply within 30 minutes of conn.confirm_prepare). Nothing was executed; tell the user (「已过期，未执行」) and prepare and ask again if it is still wanted. 外部 IM 确认已过期，未执行。',
  stale_reconfirm_required: 'The requester tapped this card more than 30 minutes after it was sent, so its actions are not released as they are. Nothing was executed. Run conn.confirm_actions {"card":"<card id>"} for the original params, then conn.confirm_prepare {"reconfirmOf":"<card id>", "requesterMemberId":…} and send the re-confirmation card it returns exactly as returned (title, summary and blocks are the original card\'s; do not change them or re-read the current state; 继续执行 / 取消, or the same two in the card\'s language); run the actions only after the requester taps its first option (继续执行 / Continue / …) on that new card. 这张卡发出超过 30 分钟才确认：原卡不放行，请用原参数发再确认卡（继续执行 / 取消），用户点「继续执行」后再执行。',
  execution_window_expired: 'The requester confirmed in time, but more than 30 minutes have passed since they tapped the confirm option (确认执行 / Confirm / …), so this confirmation can no longer run actions. Nothing was executed; tell the user (「确认后 30 分钟内未执行，已失效」) and send a new card if it is still wanted. 确认后超过 30 分钟未执行，确认已失效，需重新发卡确认。',
  action_not_listed: 'This call (app / action / connection / parameters) is not one of the actions listed on the card. Send a new card for it. 本次调用不在卡上列出的动作里，需要发新卡确认。',
  digest_mismatch: `The parameters differ from what the requester confirmed. Do NOT change them silently: tell the user in plain words what \`user_message\` says (in the card's language; Chinese: 「${DIGEST_MISMATCH_USER_TEXT}」) and send a new card built from the current parameters with conn.confirm_prepare.`,
  already_used: 'This confirmation was already used for this action (or the whole card is used up); it cannot authorize again. 这张卡已用过，不能再次授权。',
  card_stopped: 'An earlier action on this card failed, so the remaining ones were stopped. Send a new card for them. 前一条失败后已停止；剩余操作需重新发卡确认。',
  external_malformed: 'An external-IM confirmation needs external:true with id (from conn.confirm_prepare with external:{channel, endpoint}), by (who confirmed), at (when) and text (their exact reply). 外部 IM 确认需带 conn.confirm_prepare 返回的 id，并写明确认人、时间和原话。',
  external_not_found: 'No prepared external confirmation with this id (never prepared, cleared, or pushed out). Run conn.confirm_prepare with lang and external:{channel, endpoint} again and ask the requester again. 找不到这条外部确认记录，请重新 conn.confirm_prepare 并重新询问。',
  external_unverified: 'The requester\'s latest message in the prepared chat / thread (after the prepare, within 30 minutes) is not exactly this text, or nothing from them was found, or the message store could not be read or parsed. Pass text = the requester\'s exact reply (the current message only, not quoted or earlier text); a reply from anyone else, in another thread, or followed by a later message from the requester does not count. If they have not replied yet, end the turn and wait. 发起人在该会话 / 话题里准备之后的最新一条消息必须与 text 完全一致（不含引用和上下文）；别人的回复、其他话题里的回复都不算。尚未回复请等待。',
  external_in_workspace: 'This call is in a Workspace (OpenMax) conversation, where only a confirmation card counts; an external-IM text confirmation is refused. Run conn.confirm_prepare and send the card. Workspace 会话里只认确认卡，请发确认卡。',
  requester_missing: 'requesterMemberId is required for a confirmed write: pass the member who asked for this task (the same one the card was asked of). 需要传入本次任务发起人的 requesterMemberId。',
  answerer_not_human: 'The card was answered by a non-human member (e.g. an Agent); only the human requester can confirm. Send a new card. 确认必须由发起人本人（人类成员）点击。',
  confirmation_malformed: 'confirmation must be the card message id (string), {cardMessageId}, or {external:true, id, by, at, text}.',
});

export function gateError(code, reason, { effect, cardMessageId, irreversible = false, lang } = {}) {
  const hint = code === 'confirmation_required'
    ? REQUIRED_HINT.replace('%EFFECT%', effect || 'write')
    : GATE_HINTS[reason] || '';
  let msg;
  if (code !== 'confirmation_required') {
    msg = `confirmation rejected (${reason})${cardMessageId ? ` for card ${cardMessageId}` : ''} — nothing was sent`;
  } else if (irreversible) {
    msg = `confirmation required: this connector action is marked ${IRREVERSIBLE_MARKER} in its catalog and always needs the requester's confirmation, whatever the connector_confirm switch says — nothing was sent`;
  } else {
    msg = `confirmation required: this connector action is a ${effect || 'write'} and the connector is in the write-confirmation scope — nothing was sent`;
  }
  return Object.assign(new Error(msg), {
    status: 403, code, ...(reason ? { reason } : {}), hint, sent: false, gate: true,
    ...(irreversible ? { irreversible: true } : {}),
    ...(reason === 'digest_mismatch' ? { user_message: confirmTexts(lang).mismatch } : {}),
  });
}

/** The log string of a gate rejection: rejected:<code>[:<reason>]. */
export function rejectedOutcome(err) {
  return `rejected:${err.code}${err.reason ? `:${err.reason}` : ''}`;
}

// ---------------------------------------------------------------------------
//  The gate
// ---------------------------------------------------------------------------

/**
 * Receipt `actor.kind` values that mean a human member tapped. cws-comm sends
 * "human_member"; "human" is accepted as its short form. Anything else
 * (an Agent, a missing kind) cannot confirm.
 */
export const HUMAN_ACTOR_KINDS = Object.freeze(['human_member', 'human']);

function normalizeConfirmation(c) {
  if (c === undefined || c === null || c === '') return null;
  if (typeof c === 'string' || typeof c === 'number') return { cardMessageId: String(c) };
  if (!isObj(c)) return { malformed: true };
  if (c.external === true) return { external: true, id: c.id, by: c.by, at: c.at, text: c.text };
  const id = c.cardMessageId ?? c.card_message_id ?? c.messageId;
  if (typeof id === 'string' || typeof id === 'number') return { cardMessageId: String(id) };
  return { malformed: true };
}

function matches(a, call) {
  const apps = new Set([call.slug, call.applicationId, call.app].filter(nonEmptyString).map(String));
  return apps.has(String(a.app)) && String(a.action) === String(call.action)
    && String(a.connectionId) === String(call.connectionId);
}

/**
 * Check a confirmation for a call and, when it passes, CONSUME the matching
 * card action before anything is sent (a concurrent second call then sees
 * already_used). Throws a gate error (status 403) on any failure; a card-level
 * failure (stopped / used / expired) leaves the record as it is.
 *
 * @param {object} args
 * @param {*} args.confirmation       as passed to conn.invoke
 * @param {object} args.call          { app, slug, applicationId, connectionId, action, digest, effect, irreversible? }
 * @param {string} args.requesterMemberId  required: the member who asked for the task
 * @param {string} [args.conversationId]   the Workspace conversation of the call, when there is one
 * @param {object[]|null} [args.externalRows]  inbound C4 rows (external confirmations only; see findExternalReply)
 * @param {number} [args.now]
 * @param {string} [args.file]
 * @returns {{mode:"card", cardMessageId, actionIndex, confirmer} | {mode:"external", cardMessageId, actionIndex, by, at, agent_at, evidence}}
 */
export function checkConfirmation({
  confirmation, call, requesterMemberId, conversationId, externalRows = null, now = Date.now(), file = PENDING_QUESTIONS_PATH,
}) {
  const c = normalizeConfirmation(confirmation);
  if (!c) throw gateError('confirmation_required', null, { effect: call.effect, irreversible: !!call.irreversible });
  if (c.malformed) throw gateError('confirmation_invalid', 'confirmation_malformed');
  if (!nonEmptyString(requesterMemberId)) throw gateError('confirmation_invalid', 'requester_missing');
  if (c.external) {
    // External-IM text confirmations are for requests that came from an
    // external IM. A call made in a Workspace conversation must use a card.
    if (conversationId !== undefined && conversationId !== null && String(conversationId).trim() !== '') {
      throw gateError('confirmation_invalid', 'external_in_workspace');
    }
    if (![c.id, c.by, c.at, c.text].every(nonEmptyString)) throw gateError('confirmation_invalid', 'external_malformed');
    return checkExternalConfirmation({ c, call, requesterMemberId, externalRows, now, file });
  }
  const cardMessageId = c.cardMessageId;
  const fail = (reason, lang) => gateError('confirmation_invalid', reason, { cardMessageId, lang });
  return mutatePendingQuestions((records, changed) => {
    const r = records.find((x) => String(x.cardMessageId) === cardMessageId);
    if (!r) throw fail('card_not_found');
    if (r.kind !== CONNECTOR_CONFIRM_KIND) throw fail('wrong_kind');
    if (r.status === 'stopped') throw fail('card_stopped');
    // No tap deadline (OPENM-1668). A card an older plugin marked `expired`
    // can only be tapped late, which the stale rule below catches.
    if (r.status === 'used') throw fail('already_used');
    const o = r.outcome;
    // Only the bridge's receipt-sourced outcome counts. A card with no answer
    // but a bystander's tap on record may have been closed by that tap (an
    // older quick-reply confirmation card closed on its first click; the form
    // card's answerers stop that at the platform): answerer_not_asked, whose
    // hint says to re-prepare and send a new card if it is closed.
    if (!o || o.source !== 'receipt') {
      throw fail(Array.isArray(r.ignoredReceipts) && r.ignoredReceipts.length ? 'answerer_not_asked' : 'not_answered');
    }
    const askedOf = askedOfList(r);
    if (!o.actorMemberId || !askedOf.includes(memberIdKey(o.actorMemberId))) throw fail('answerer_not_asked');
    if (!HUMAN_ACTOR_KINDS.includes(String(o.actorKind || ''))) throw fail('answerer_not_human');
    if (!askedOf.includes(memberIdKey(requesterMemberId))) throw fail('not_requester');
    if (o.optionIndex !== CONFIRM_OPTION_INDEX) throw fail('not_confirmed');
    // Stale tap (OPENM-1668 Q4): a tap (receipt-sourced o.at, never
    // agent-supplied) more than 30 minutes after the card was sent does not
    // release the card's actions; the requester is asked again.
    const asked = Date.parse(r.askedAt);
    const answeredAt = Date.parse(o.at);
    if (Number.isNaN(asked) || Number.isNaN(answeredAt) || answeredAt - asked > CONFIRM_CARD_STALE_MS) {
      throw fail('stale_reconfirm_required');
    }
    // Actions run within 30 minutes of the tap.
    if (now - answeredAt > CONFIRM_EXEC_WINDOW_MS) throw fail('execution_window_expired');
    const actionIndex = consumeAction(r, call, now, fail);
    changed();
    return { mode: 'card', cardMessageId, actionIndex, confirmer: String(o.actorMemberId) };
  }, { file });
}

/**
 * Find the listed action matching `call` (app / action / connection and
 * digest) that is not used yet and mark it used on `r`. Throws `fail(reason)`
 * (digest_mismatch / action_not_listed / already_used) otherwise.
 */
function consumeAction(r, call, now, fail) {
  const actions = Array.isArray(r.meta?.actions) ? r.meta.actions : [];
  const consumed = new Set(Array.isArray(r.consumed) ? r.consumed : []);
  const same = actions.map((a, i) => ({ a, i })).filter(({ a }) => a && matches(a, call));
  const exact = same.filter(({ a }) => String(a.digest) === String(call.digest));
  if (exact.length === 0) throw fail(same.length ? 'digest_mismatch' : 'action_not_listed', r.meta?.lang);
  const free = exact.find(({ i }) => !consumed.has(i));
  if (!free) throw fail('already_used');
  consumed.add(free.i);
  r.consumed = [...consumed].sort((x, y) => x - y);
  r.lastConsumedAt = new Date(now).toISOString();
  if (r.consumed.length >= actions.length) r.status = 'used';
  return free.i;
}

// ---------------------------------------------------------------------------
//  External-IM confirmations
// ---------------------------------------------------------------------------

/** XML entities the IM components escape message text with (escapeXml). */
const XML_ENTITIES = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&#39;': "'" };

/**
 * A reply's comparable form: XML entities decoded (lark / feishu / wecom
 * escape the message text in C4), whitespace runs collapsed, trimmed.
 */
export function normalizeReplyText(t) {
  return String(t ?? '')
    .replace(/&(?:amp|lt|gt|quot|apos|#39);/g, (m) => XML_ENTITIES[m])
    .replace(/\s+/g, ' ')
    .trim();
}

/** A C4 timestamp ("YYYY-MM-DD HH:MM:SS" UTC, or ISO / epoch ms) → ms. */
export function c4RowTime(v) {
  if (typeof v === 'number') return v;
  const s = String(v ?? '');
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
}

/**
 * Endpoint params that name one MESSAGE (or the message it replies to), not
 * the chat. Everything else — the chat id, `type:`, and the thread / topic
 * (`thread:`) — is the chat, so a reply in another thread of the same group
 * is another chat.
 */
export const CHAT_KEY_DROPPED_PARAMS = Object.freeze(['msg', 'req', 'replyKey', 'root', 'parent']);

/** The chat identity of an endpoint: message-level params dropped, thread kept. */
export function externalChatKey(endpoint) {
  const parts = String(endpoint ?? '').trim().split('|');
  return [parts[0], ...parts.slice(1).filter((p) => {
    const i = p.indexOf(':');
    return !(i > 0 && CHAT_KEY_DROPPED_PARAMS.includes(p.slice(0, i)));
  })].join('|');
}

const CUR_OPEN = '<current-message>';
const CUR_CLOSE = '</current-message>';
/** Context blocks the components put before <current-message>. */
const CONTEXT_BLOCK_RE = /<(?:group-context|replying-to|thread-context|thread-root|smart-mode)>/;
/** Trailing pointers the components / C4 append after the message. */
const TRAILER_RE = /[ \t]*----[ \t]+(?:reply via|file):[^\n]*$/;

const count = (s, sub) => s.split(sub).length - 1;

/**
 * Parse an inbound C4 row's content into {sender, body}: the sender as the
 * component wrote it ("<sender> said:") and ONLY the current message's text
 * (never the <group-context> / <replying-to> / <thread-context> blocks).
 * Shapes (see each component's formatter):
 *   "[Lark DM]\n<replying-to>…</replying-to>\n\n<current-message>\nNAME said: TEXT\n</current-message>"  (lark, wecom)
 *   "[Feishu GROUP:x] NAME said: <group-context>…</group-context>\n\n<current-message>\nTEXT\n</current-message>"  (feishu, telegram, discord, zalo, whatsapp-business)
 *   "[WeChat DM] NAME said: TEXT"  (wechat, whatsapp, dingtalk DM: no blocks; a dingtalk group row appends recent context after the text, so it normally does not equal the reply)
 * each optionally followed by " ---- reply via: …" / " ---- file: …".
 * Returns null — and the caller fails closed — for anything else: an
 * overflowed (truncated) row, no "[…]" envelope, no sender, more than one
 * <current-message>, context blocks without a <current-message>, or text
 * after </current-message>.
 */
export function parseC4Inbound(content) {
  let s = String(content ?? '');
  if (s.includes('[C4] ⚠️ TRUNCATED') || s.includes('[C4] Full message')) return null;
  for (let i = 0; i < 3 && TRAILER_RE.test(s); i += 1) s = s.replace(TRAILER_RE, '');
  s = s.trimEnd();
  const env = /^\[[^\]\n]+\]/.exec(s);
  if (!env) return null;
  let rest = s.slice(env[0].length);
  // Sender on the envelope line: "[…] NAME said: …".
  const head = /^[ \t]+([^\n]*?\S)[ \t]+said:[ \t]*/.exec(rest);
  let sender = head ? head[1] : null;
  if (head) rest = rest.slice(head[0].length);
  const opens = count(rest, CUR_OPEN);
  let body;
  if (opens === 0) {
    if (!sender || CONTEXT_BLOCK_RE.test(rest) || rest.includes(CUR_CLOSE)) return null;
    body = rest;
  } else {
    if (opens !== 1 || count(rest, CUR_CLOSE) !== 1 || !rest.endsWith(CUR_CLOSE)) return null;
    body = rest.slice(rest.indexOf(CUR_OPEN) + CUR_OPEN.length, rest.length - CUR_CLOSE.length);
    if (!sender) {
      // The sender inside the block: "<current-message>\nNAME said: TEXT".
      const inner = /^\s*([^\n]*?\S)[ \t]+said:[ \t]?/.exec(body);
      if (!inner) return null;
      sender = inner[1];
      body = body.slice(inner[0].length);
    }
  }
  sender = normalizeReplyText(sender);
  if (!sender) return null;
  return { sender, body: normalizeReplyText(body) };
}

/** The reply equals the expected text, exactly (or after leading @mentions). */
export function replyTextMatches(body, text) {
  const want = normalizeReplyText(text);
  if (!want) return false;
  const got = normalizeReplyText(body);
  return got === want || got.replace(/^(?:@\S+\s+)+/, '') === want;
}

/**
 * The inbound C4 row that carries the external reply, or null (fail closed).
 * Candidates: same channel, same chat (externalChatKey: thread kept), after
 * the request row (`record.requestRowId`) and received at or after the
 * prepare (to the second) within the 30-minute confirm window. Every
 * candidate must parse (parseC4Inbound) — one that does not means null. Of
 * the candidates sent by the requester (`record.requesterSender`, parsed from
 * the request row at prepare), the LATEST must be exactly `text`: a later
 * 「先别动」 from the requester overrides an earlier 「确认」, and anyone else's
 * message never counts.
 */
export function findExternalReply(rows, record, text) {
  if (!normalizeReplyText(text) || !Array.isArray(rows)) return null;
  const requester = normalizeReplyText(record.requesterSender);
  if (!requester) return null;
  const asked = Date.parse(record.askedAt);
  if (Number.isNaN(asked)) return null;
  const from = Math.floor(asked / 1000) * 1000;
  const channel = String(record.channel || '').toLowerCase();
  const chat = externalChatKey(record.endpoint);
  const afterId = Number.isInteger(record.requestRowId) ? record.requestRowId : null;
  let latest = null;
  for (const row of rows) {
    if (String(row?.channel || '').toLowerCase() !== channel) continue;
    if (externalChatKey(row.endpoint_id ?? row.endpoint) !== chat) continue;
    if (afterId !== null && !(Number(row.id) > afterId)) continue;
    const at = c4RowTime(row.timestamp);
    if (!Number.isFinite(at) || at < from || at - asked > CONNECTOR_CONFIRM_TTL_MS) continue;
    const msg = parseC4Inbound(row.content);
    if (!msg) return null;
    if (msg.sender !== requester) continue;
    const order = Number.isFinite(Number(row.id)) ? Number(row.id) : at;
    if (!latest || order > latest.order) latest = { order, row, at, msg };
  }
  if (!latest || !replyTextMatches(latest.msg.body, text)) return null;
  return { id: latest.row.id ?? null, at: new Date(latest.at).toISOString(), sender: latest.msg.sender };
}

/**
 * conn.confirm_prepare for a request from an external IM: write a pending
 * confirmation record (no card is sent). The Agent asks in that chat, and
 * conn.invoke then passes {external:true, id, by, at, text}.
 */
export function createExternalConfirmRecord({
  actions, requesterMemberId, channel, endpoint, requestRow, lang, now = Date.now(), file = PENDING_QUESTIONS_PATH,
}) {
  if (!Array.isArray(actions) || actions.length === 0) throw new Error('external confirmation: actions are required');
  if (!nonEmptyString(requesterMemberId)) throw new Error('external confirmation: requesterMemberId is required');
  const ch = String(channel ?? '').trim().toLowerCase();
  if (!EXTERNAL_IM_CHANNELS.includes(ch)) {
    throw Object.assign(new Error(`external confirmation: channel must be the external IM the request came from (one of ${EXTERNAL_IM_CHANNELS.join(', ')}; not ${JSON.stringify(ch || channel)}); in Workspace send a confirmation card`), { status: 400, code: 'external_channel_refused' });
  }
  const ep = externalChatKey(endpoint);
  if (!ep || !ep.split('|')[0] || /[\r\n\0]/.test(String(endpoint))) throw Object.assign(new Error('external confirmation: endpoint (the reply-via endpoint of the request) is required'), { status: 400 });
  // The requester as that chat knows them: the sender of the request row (the
  // inbound C4 row on exactly this reply-via endpoint). The reply must come
  // from the same sender.
  const reqMsg = requestRow && String(requestRow.channel || '').toLowerCase() === ch && requestRow.endpoint_id === String(endpoint).trim()
    ? parseC4Inbound(requestRow.content) : null;
  if (!reqMsg) {
    throw Object.assign(new Error('external confirmation: the request message was not found in the message store on exactly this channel / endpoint within the last 30 minutes (or its sender could not be read). Pass external.endpoint verbatim from the request\'s reply-via line; in Workspace send a confirmation card'), { status: 400, code: 'external_request_not_found' });
  }
  const id = `extc_${crypto.randomBytes(12).toString('hex')}`;
  const record = {
    kind: CONNECTOR_CONFIRM_EXTERNAL_KIND,
    cardMessageId: id,
    id,
    external: true,
    channel: ch,
    endpoint: ep,
    requesterMemberId: requesterMemberId.trim(),
    requesterSender: reqMsg.sender,
    requestRowId: Number.isInteger(Number(requestRow.id)) ? Number(requestRow.id) : null,
    askedAt: new Date(now).toISOString(),
    meta: { actions, ...(confirmLang(lang) ? { lang: confirmLang(lang) } : {}) },
    consumed: [],
  };
  mutatePendingQuestions((records, changed) => {
    records.push(record);
    const kept = trimPendingQuestions(records, PENDING_QUESTIONS_MAX, now);
    records.splice(0, records.length, ...kept);
    changed();
  }, { file });
  return record;
}

/**
 * The external path of checkConfirmation. Check and consume happen in ONE
 * locked read-modify-write of pending-questions.json, the same critical
 * section as a card's.
 *
 * Window 1: the gate must first see the confirmation within 30 minutes of the
 * prepare; that moment (the gate's clock, never the Agent's `at`) is stored
 * as `confirmedAt`. Window 2: actions run within 30 minutes of `confirmedAt`.
 * On first sight the reply text must be an inbound C4 row on the prepared
 * chat (`externalRows`, read by the caller); it is recorded as `evidence`.
 */
function checkExternalConfirmation({ c, call, requesterMemberId, externalRows, now, file }) {
  const id = String(c.id);
  const fail = (reason, lang) => gateError('confirmation_invalid', reason, { cardMessageId: id, lang });
  return mutatePendingQuestions((records, changed) => {
    const r = records.find((x) => String(x.cardMessageId) === id);
    if (!r) throw fail('external_not_found');
    if (r.kind !== CONNECTOR_CONFIRM_EXTERNAL_KIND) throw fail('wrong_kind');
    if (r.status === 'stopped') throw fail('card_stopped');
    if (r.status === 'expired') throw fail('expired');
    if (r.status === 'used') throw fail('already_used');
    if (String(r.requesterMemberId || '') !== String(requesterMemberId)) throw fail('not_requester');
    const asked = Date.parse(r.askedAt);
    if (Number.isNaN(asked)) throw fail('expired');
    let confirmedAt = Date.parse(r.confirmedAt);
    let first = false;
    if (Number.isNaN(confirmedAt)) {
      if (now - asked > CONNECTOR_CONFIRM_TTL_MS) throw fail('expired');
      const evidence = findExternalReply(externalRows, r, c.text);
      if (!evidence) throw fail('external_unverified');
      confirmedAt = now;
      first = true;
      r.evidence = evidence;
    }
    if (now - confirmedAt > CONFIRM_EXEC_WINDOW_MS) throw fail('execution_window_expired');
    const actionIndex = consumeAction(r, call, now, fail);
    if (first) {
      r.confirmedAt = new Date(now).toISOString();
      r.confirmedBy = String(c.by);
      r.confirmedText = String(c.text).slice(0, 500);
      r.agentAt = String(c.at);
    }
    changed();
    return {
      mode: 'external', cardMessageId: id, actionIndex, by: String(c.by), at: r.confirmedAt,
      agent_at: String(c.at), evidence: r.evidence,
    };
  }, { file });
}

/**
 * An action consumed from a card failed: stop the card so its remaining
 * actions are rejected (card_stopped) and need a new confirmation.
 */
export function markConfirmStopped(cardMessageId, { reason = 'action_failed', actionIndex, now = Date.now(), file = PENDING_QUESTIONS_PATH } = {}) {
  return mutatePendingQuestions((records, changed) => {
    const r = records.find((x) => String(x.cardMessageId) === String(cardMessageId));
    if (!r || (r.kind !== CONNECTOR_CONFIRM_KIND && r.kind !== CONNECTOR_CONFIRM_EXTERNAL_KIND)) return false;
    r.status = 'stopped';
    r.stoppedAt = new Date(now).toISOString();
    r.stoppedReason = reason;
    if (actionIndex !== undefined) r.stoppedAtAction = actionIndex;
    changed();
    return true;
  }, { file });
}

// ---------------------------------------------------------------------------
//  Bridge side: receipt outcome + confirm_actions view
// ---------------------------------------------------------------------------

/** At most this many ignored (not-asked) taps are kept on a card record. */
export const IGNORED_RECEIPTS_MAX = 10;

/**
 * Write a confirmation card's answer from a TRUSTED receipt (`receiptFacts`,
 * which only returns facts for a system-sent interaction receipt). Only
 * `connector.write_confirm` records are touched; the first receipt from a
 * member the card was asked of wins (a redelivery changes nothing). A tap by
 * anyone else is not recorded as the answer: it is kept in `ignoredReceipts`
 * and `{ignored:true, reason, actorMemberId}` is returned. Returns the written
 * outcome, or null when nothing was written.
 */
export function recordConfirmReceipt(facts, { now = Date.now(), file = PENDING_QUESTIONS_PATH } = {}) {
  if (!facts || !facts.cardMessageId) return null;
  return mutatePendingQuestions((records, changed) => {
    const r = records.find((x) => String(x.cardMessageId) === String(facts.cardMessageId));
    if (!r || r.kind !== CONNECTOR_CONFIRM_KIND) return null;
    if (r.outcome?.source === 'receipt') return null;
    if (facts.cardConversationId && r.conversationId && String(facts.cardConversationId) !== String(r.conversationId)) return null;
    // A form receipt answers a form card (OPENM-1667), a choice receipt a
    // quick-reply card (sent before it); a mismatch is not this card's answer.
    if ((facts.interactionType === 'form') !== (r.interactionType === 'form')) return null;
    const actionId = Array.isArray(facts.selectedActionIds) ? facts.selectedActionIds[0] : undefined;
    // A tap by someone the card was not asked of is not the answer: it is
    // noted (bounded, once per receipt) and never used as the answer, so one
    // wrong tap in a group cannot confirm or use up the card. The form card's
    // `answerers` make the platform refuse such a submit, so this is the fallback
    // for an older quick-reply confirmation card (which closed on its first
    // click; the gate then answers answerer_not_asked and the Agent sends a
    // new card) and for a DM, where answerers are dropped.
    if (!facts.actorMemberId || !askedOfList(r).includes(memberIdKey(facts.actorMemberId))) {
      const ignored = Array.isArray(r.ignoredReceipts) ? r.ignoredReceipts : [];
      const entry = {
        actorMemberId: facts.actorMemberId || '', actorKind: facts.actorKind || '', actionId: actionId ?? null,
        settledAt: facts.settledAt || null, receivedAt: new Date(now).toISOString(),
      };
      if (!ignored.some((x) => x.actorMemberId === entry.actorMemberId && x.settledAt === entry.settledAt && x.actionId === entry.actionId)) {
        r.ignoredReceipts = [...ignored, entry].slice(-IGNORED_RECEIPTS_MAX);
        changed();
      }
      return { ignored: true, reason: 'answerer_not_asked', actorMemberId: entry.actorMemberId };
    }
    const optionIndex = facts.interactionType === 'form'
      ? formConfirmOptionIndex(r, facts)
      : (Array.isArray(r.actionIds) && actionId !== undefined ? r.actionIds.indexOf(actionId) : -1);
    const settled = Date.parse(facts.settledAt);
    r.outcome = {
      source: 'receipt',
      actorMemberId: facts.actorMemberId || '',
      actorKind: facts.actorKind || '',
      actionId: actionId ?? null,
      optionIndex,
      at: new Date(Number.isNaN(settled) ? now : settled).toISOString(),
      receivedAt: new Date(now).toISOString(),
    };
    changed();
    return r.outcome;
  }, { file });
}

/**
 * The option a form confirmation receipt chose, against the option ids the
 * send recorded for the `confirm` question: exactly one id and no "other",
 * else -1 (which the gate reads as not confirmed).
 */
function formConfirmOptionIndex(r, facts) {
  const ids = Array.isArray(r.fields?.[CONFIRM_FIELD_KEY]) ? r.fields[CONFIRM_FIELD_KEY].map(String) : [];
  const selected = Array.isArray(facts.selectedActionIds) ? facts.selectedActionIds : [];
  const other = Array.isArray(facts.otherSelected) ? facts.otherSelected : [];
  if (selected.length !== 1 || other.length || facts.selectedCount > 1) return -1;
  return ids.indexOf(String(selected[0]));
}

/**
 * The line the bridge appends to a confirmation card's receipt once the
 * requester's 确认执行 / 继续执行 is recorded (OPENM-1668), or null for any
 * other receipt. It only points at conn.confirm_actions; the params are never
 * put in the receipt (it lands in C4).
 */
export function confirmReceiptHint(cardMessageId, { file = PENDING_QUESTIONS_PATH } = {}) {
  const r = findPendingQuestion(cardMessageId, { file });
  if (!r || r.kind !== CONNECTOR_CONFIRM_KIND) return null;
  const o = r.outcome;
  if (o?.source !== 'receipt' || o.optionIndex !== CONFIRM_OPTION_INDEX) return null;
  return `[connector write confirmation] This receipt confirms connector write-confirmation card ${r.cardMessageId}. `
    + `Run conn.confirm_actions {"card":"${r.cardMessageId}"} to get the confirmed actions with their original params, and follow its instruction `
    + '(stale: true means ask the requester again with a re-confirmation card first).';
}

/**
 * The bridge's receipt step (OPENM-1668): record the answer
 * (`recordConfirmReceipt`) and return `{outcome, hint}`. `hint` is the
 * confirmReceiptHint line only when THIS receipt recorded the requester's
 * confirm: a redelivered receipt (nothing written), a bystander's tap
 * (`ignored`) or a cancel gets none, so the Agent is pointed at
 * conn.confirm_actions once.
 */
export function recordConfirmReceiptWithHint(facts, { now = Date.now(), file = PENDING_QUESTIONS_PATH } = {}) {
  const outcome = recordConfirmReceipt(facts, { now, file });
  const hint = outcome && !outcome.ignored ? confirmReceiptHint(facts.cardMessageId, { file }) : null;
  return { outcome, hint };
}

/**
 * What conn.confirm_actions returns for a confirmation card record: each
 * action with its original params (looked up by digest with `paramsOf`, from
 * confirm-params.json — the record itself holds only digests), when the card was sent and
 * answered, and whether the tap is stale (more than 30 minutes after the send,
 * or — not answered yet — the card is already older than that).
 */
export function confirmActionsView(r, { now = Date.now(), paramsOf = () => undefined } = {}) {
  const actions = Array.isArray(r.meta?.actions) ? r.meta.actions : [];
  const consumed = new Set(Array.isArray(r.consumed) ? r.consumed : []);
  const asked = Date.parse(r.askedAt);
  const o = r.outcome?.source === 'receipt' ? r.outcome : null;
  const answeredAt = o ? Date.parse(o.at) : NaN;
  const answer = !o ? 'not_answered' : o.optionIndex === CONFIRM_OPTION_INDEX ? 'confirmed' : 'cancelled';
  const ref = Number.isNaN(answeredAt) ? now : answeredAt;
  const stale = Number.isNaN(asked) || ref - asked > CONFIRM_CARD_STALE_MS;
  const list = actions.map((a, i) => {
    const p = typeof a?.digest === 'string' ? paramsOf(a.digest) : undefined;
    const has = p !== undefined;
    return {
      index: i, app: a?.app, action: a?.action, connectionId: a?.connectionId, summary: a?.summary,
      ...(a?.effect ? { effect: a.effect } : {}),
      digest: a?.digest,
      params: has ? p : null,
      params_available: has,
      used: consumed.has(i),
    };
  });
  const allParams = list.every((a) => a.params_available);
  const out = {
    card: String(r.cardMessageId),
    conversationId: r.conversationId,
    requesterMemberId: askedOfList(r)[0] || null,
    status: r.status || (answer === 'not_answered' ? 'waiting' : 'answered'),
    answer,
    sent_at: r.askedAt,
    sent_at_local: formatLocalTime(r.askedAt) || r.askedAt,
    elapsed_minutes: Number.isNaN(asked) ? null : Math.floor((now - asked) / 60_000),
    answered_at: o ? o.at : null,
    tapped_after_minutes: Number.isNaN(asked) || Number.isNaN(answeredAt) ? null : Math.floor((answeredAt - asked) / 60_000),
    stale,
    stale_after_minutes: CONFIRM_CARD_STALE_MS / 60_000,
    actions: list,
  };
  let instruction;
  if (answer === 'not_answered') {
    instruction = 'The requester has not answered this card yet. End the turn and wait for the receipt; do not poll.';
  } else if (answer === 'cancelled') {
    instruction = 'The requester chose cancel (the second option). Do not execute; tell them it was cancelled.';
  } else if (r.status === 'used' || r.status === 'stopped') {
    instruction = `This card is ${r.status}; it cannot authorize anything more. Send a new card if something is still wanted.`;
  } else if (stale) {
    instruction = `STALE: the card was tapped more than 30 minutes after it was sent (sent ${out.sent_at_local}). Do NOT execute its actions. `
      + (allParams
        ? `Run conn.confirm_prepare {"reconfirmOf":"${out.card}","requesterMemberId":"${out.requesterMemberId}"} (it rebuilds the same actions and params, same digests) `
        : 'Run conn.confirm_prepare with these same actions and their original params (same digests; actions without stored params must be re-supplied identically) plus "reconfirmOf":"' + out.card + '" ')
      + 'and send the re-confirmation card it returns exactly as returned: its title (「再次确认：…」), summary and blocks are the original card\'s body — do not add, drop or change a block and do not re-read the current state (stock, price, …) into it; '
      + 'question 「这张卡发出已超过 30 分钟（发出时间 …），是否仍按以下内容执行？」, options 继续执行 / 取消 — or the same in the original card\'s language. '
      + 'After the requester taps the first option (继续执行 / Continue / …) on the NEW card, run conn.invoke with confirmation=<new card id> and these params; the second option (取消 / Cancel / …) → do nothing.';
  } else {
    instruction = `Run conn.invoke for each action not yet used with confirmation="${out.card}", requesterMemberId, and EXACTLY the params listed here, within 30 minutes of the tap.`
      + (allParams ? '' : ' Actions with params_available:false have no stored params (an older card or credential-bearing params): re-supply exactly the params you prepared, or the gate rejects them (digest_mismatch).');
  }
  out.instruction = instruction;
  return out;
}
