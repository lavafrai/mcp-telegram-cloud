import type { TelegramService } from "@overpod/mcp-telegram/service";
import { css, cx } from "hono/css";
import type { FC } from "hono/jsx";
import { getPeerId } from "teleproto/Utils.js";
import { ChatAcl, defaultSignature } from "../chat-acl.js";
import type { SessionManager } from "../session-manager.js";
import { card, tg } from "../styles.js";
import { Layout } from "./Layout.js";

const panel = css`
 max-width:820px;text-align:left;padding:24px;overflow-wrap:anywhere;
 h2{margin:24px 0 8px;font-size:18px}
 p{margin:10px 0;line-height:1.5}
 a{color:${tg.link}}
 form,nav{display:flex;align-items:end;gap:12px;flex-wrap:wrap;padding:16px 0;border-bottom:1px solid ${tg.divider}}
 label{display:grid;gap:5px;flex:1;min-width:120px}
 input,select,button{padding:10px;border-radius:10px;border:1px solid ${tg.divider};font:inherit;min-width:0;width:100%}
 button{background:${tg.button};color:white;width:auto;cursor:pointer}
 pre{white-space:pre-wrap;overflow-wrap:anywhere;padding:16px;background:${tg.secondaryBg}}
`;
export async function permissionContext(sessions: SessionManager, owner: string, id: number) {
  const attachment = sessions.getAccountAttachmentId(owner, id);
  if (!attachment) throw Error();
  const telegram = await sessions.ensureAccountSession(owner, id);
  if (!(await telegram.ensureConnected())) throw Error();
  const me = await telegram.getMe();
  const check = () => {
    if (sessions.getAccountAttachmentId(owner, id) !== attachment || sessions.getSession(owner, id) !== telegram)
      throw Error();
  };
  check();
  return { check, telegram, me, acl: new ChatAcl(sessions.getDb(), owner, me.id, attachment) };
}
export async function dialogChoices(telegram: TelegramService) {
  const names = new Map<string, string>();
  const client = telegram.getClient();
  if (client)
    for await (const d of client.iterDialogs({ limit: 100 })) {
      if (d.entity && d.name) names.set(getPeerId(d.entity), d.name);
    }
  return names;
}
export const PermissionsPage: FC<{
  acl: ChatAcl;
  names: Map<string, string>;
  id: number;
  me: string;
  accounts: number[];
  ru: boolean;
  notice?: string;
}> = ({ acl, names, id, me, accounts, ru, notice }) => {
  const t = (en: string, rus: string) => (ru ? rus : en);
  const title = t("Telegram chat permissions", "Права доступа к чатам");
  const rules = acl.rules();
  const global = rules.find((r) => !r.peer);
  const pending = acl.pending();
  const modes = (name: string, selected: string, local: boolean) => (
    <label>
      {name === "read" ? t("Read", "Чтение") : name === "edit" ? t("Edit", "Редактирование") : t("Send", "Отправка")}
      <select name={name}>
        {Object.entries({
          ...(local ? { inherit: t("Inherit", "Наследовать") } : {}),
          allow: t("Allow", "Разрешить"),
          ...(name !== "read" ? { ask: t("Ask", "Спросить") } : {}),
          deny: t("Deny", "Запретить"),
        }).map(([value, label]) => (
          <option value={value} selected={selected === value}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
  const hidden = (
    <>
      <input type="hidden" name="attachment" value={acl.attachment} />
      <input type="hidden" name="revision" value={acl.revision()} />
    </>
  );
  const save = <button type="submit">{t("Save", "Сохранить")}</button>;
  return (
    <Layout title={title} lang={ru ? "ru" : "en"}>
      <main class={cx(card, panel)}>
        <a href="/my/settings">← {t("Settings", "Настройки")}</a>
        <h1>{title}</h1>
        <nav>
          {accounts.map((n) => (
            <a href={`?account=${n}`}>{n === id ? `✓ ${me}` : t("Account ", "Аккаунт ") + n}</a>
          ))}
        </nav>
        {notice === "sent" && <p role="status">{t("Done.", "Выполнено.")}</p>}
        {notice === "saved" && <p role="status">{t("Saved.", "Сохранено.")}</p>}
        <h2>
          {t("Review within five minutes", "Подтвердите в течение пяти минут")} ({pending.length})
        </h2>
        {pending.map((r) => (
          <section>
            <p>
              {r.reaction
                ? t("Reactions in", "Реакции в чате")
                : r.edit
                  ? t("Edit in", "Редактировать в")
                  : t("Send to", "Получатель")}{" "}
              <bdi>{names.get(r.peer)}</bdi> <code>{r.peer}</code>
            </p>
            {r.edit && (
              <>
                <p>
                  {t("Original message", "Исходное сообщение")} #{r.edit.messageId}
                </p>
                <pre dir="auto">{r.edit.original}</pre>
                <p>{t("New text", "Новый текст")}</p>
              </>
            )}
            {r.media && (
              <p>
                {r.media.photo ? t("Photo", "Фото") : t("Document", "Документ")}: <bdi>{r.media.name}</bdi> (
                {r.media.size} bytes)
              </p>
            )}
            {r.reaction ? (
              <>
                <p>
                  {t("Message", "Сообщение")} #{r.reaction.messageId}
                </p>
                <pre dir="auto">{r.reaction.original || t("(No text)", "(Без текста)")}</pre>
                <p>
                  {t("Your reactions", "Ваши реакции")} · {r.reaction.before.join(" ") || t("None", "Нет")}
                </p>
                <p>
                  <strong>
                    {r.reaction.after.length
                      ? t("Set reactions", "Установить реакции")
                      : t("Remove all free reactions", "Снять все бесплатные реакции")}
                  </strong>{" "}
                  {r.reaction.after.join(" ")}
                </p>
              </>
            ) : (
              <pre dir="auto">{r.body}</pre>
            )}
            <form method="post">
              {hidden}
              <input type="hidden" name="request" value={r.id} />
              <button type="submit" name="action" value="reject">
                {t("Reject", "Отклонить")}
              </button>
              <button type="submit" name="action" value="approve">
                {r.reaction
                  ? t("Apply once", "Применить один раз")
                  : r.edit
                    ? t("Edit once", "Редактировать один раз")
                    : t("Send once", "Отправить один раз")}
              </button>
            </form>
          </section>
        ))}
        <h2>{t("Account defaults", "По умолчанию для аккаунта")}</h2>
        <p>
          {t(
            "Denying read blocks all writes. Send also controls setting and removing reactions. Automatic messages and edits include the signature. Saving a rule cancels pending requests and download links.",
            "Запрет чтения блокирует любые изменения. Право на отправку также разрешает ставить и снимать реакции. Автоматические сообщения и правки подписываются. Сохранение правила отменяет ожидающие запросы и ссылки на скачивание.",
          )}
        </p>
        <form method="post">
          {hidden}
          <input type="hidden" name="action" value="defaults" />
          {modes("read", global?.read ?? "allow", false)}
          {modes("send", global?.send ?? "ask", false)}
          {modes("edit", global?.edit === "inherit" ? "deny" : (global?.edit ?? "deny"), false)}
          <label>
            {t("Signature", "Подпись")}
            <input name="signature" maxlength={180} required value={global?.signature ?? defaultSignature} />
          </label>
          {save}
        </form>
        <h2>{t("Override by chat", "Исключения для чатов")}</h2>
        <datalist id="dialogs">
          {Array.from(names, ([peer, name]) => (
            <option value={peer}>{name}</option>
          ))}
        </datalist>
        {[...rules.filter((r) => r.peer), { peer: "", read: "inherit", send: "inherit", edit: "inherit" }].map((r) => (
          <form method="post">
            {hidden}
            <input type="hidden" name="action" value="rule" />
            <label>
              <bdi>{names.get(r.peer) ?? t("Chat ID", "ID чата")}</bdi>
              <input name="peer" list="dialogs" readonly={!!r.peer} value={r.peer} required placeholder="-100…" />
            </label>
            {modes("read", r.read, true)}
            {modes("send", r.send, true)}
            {modes("edit", r.edit, true)}
            {save}
          </form>
        ))}
      </main>
    </Layout>
  );
};
