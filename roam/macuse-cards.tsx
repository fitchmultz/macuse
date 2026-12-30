import { FileCard, Stack, Text } from "@earendil-works/elanor-react";
import { lastName } from "@earendil-works/pi-roam/v1";
import {
  CheckIcon,
  ComputerIcon,
  ErrorIcon,
  ImageIcon,
  useMessages,
  WarningIcon,
} from "@earendil-works/pi-roam/v1/web";
import {
  type CardCall,
  type ItemCall,
  type Label,
  type NestedCall,
  PathChip,
  type ToolCall,
  type ToolCard,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { cardDescription, type Detail, detailOf, file } from "./macuse-card-details.ts";
import {
  cardLabel,
  failure,
  labelParts,
  recoveryKey,
  sanitizeInline,
  shouldUsePlainHeadline,
} from "./macuse-card-format.ts";
import styles from "./macuse-cards.module.css";
import { messages } from "./messages.ts";

function label(call: CardCall, running: boolean): Label {
  return cardLabel(call, running);
}

function Screenshot({ detail }: { readonly detail: Detail }) {
  const { t } = useMessages(messages);
  const { image, target } = detail;
  if (image === undefined) {
    return null;
  }
  const name = sanitizeInline(lastName(image.path));
  const caption = [target === "" ? t("screenshot") : target, image.metadata]
    .filter(Boolean)
    .join(" · ");
  return (
    <FileCard.Root className={styles["card"]}>
      <FileCard.Icon>
        <ImageIcon />
      </FileCard.Icon>
      <FileCard.Title>
        <PathChip label={name === "" ? t("screenshot") : name} path={image.path} />
      </FileCard.Title>
      <FileCard.Description className={styles["caption"]}>{caption}</FileCard.Description>
    </FileCard.Root>
  );
}

function MacuseArtifactCard({ call }: { readonly call: ItemCall }) {
  const { t } = useMessages(messages);
  const detail = detailOf(call, t);
  if (detail.image !== undefined) {
    return (
      <Stack align="stretch" gap="small" className={styles["panel"]}>
        <Screenshot detail={detail} />
        <Notices detail={detail} />
      </Stack>
    );
  }
  const { kind, object, count } = labelParts(call, t);
  const title = shouldUsePlainHeadline(call)
    ? t("plainHeadline", object, kind, count)
    : t("headline", object, kind, false, count);
  let caption: string;
  if (detail.reason !== undefined) {
    caption = [t(detail.reason), detail.target].filter(Boolean).join(" · ");
  } else if (detail.recordingNotice !== undefined) {
    caption = detail.recordingNotice;
  } else {
    const summary = detail.facts === title ? "" : detail.facts;
    caption = [detail.target, summary].filter(Boolean).join(" · ");
  }
  return (
    <Stack align="stretch" gap="small" className={styles["panel"]}>
      <FileCard.Root className={styles["card"]}>
        <FileCard.Icon>
          <ComputerIcon />
        </FileCard.Icon>
        <FileCard.Title>{title}</FileCard.Title>
        <FileCard.Description className={styles["caption"]}>
          {caption === "" ? t("noScreenshot") : caption}
        </FileCard.Description>
      </FileCard.Root>
      <Notices detail={detail} artifact={detail.reason === undefined} />
    </Stack>
  );
}

function Notice({
  children,
  error = false,
}: {
  readonly children: string;
  readonly error?: boolean;
}) {
  return (
    <Stack
      align="start"
      direction="row"
      gap="small"
      className={error ? styles["negative"] : styles["warning"]}
    >
      {error ? <ErrorIcon /> : <WarningIcon />}
      <Text className={styles["line"]}>{children}</Text>
    </Stack>
  );
}

function Notices({
  detail,
  artifact = false,
}: {
  readonly detail: Detail;
  readonly artifact?: boolean;
}) {
  const { t } = useMessages(messages);
  const recover = recoveryKey(detail);
  return (
    <>
      {recover !== undefined && <Notice error>{t(recover)}</Notice>}
      {detail.notSent && detail.reason !== "notSent" && <Notice>{t("recoverNotSent")}</Notice>}
      {!artifact && detail.recordingNotice !== undefined && (
        <Notice>{detail.recordingNotice}</Notice>
      )}
      {detail.focus !== undefined && <Notice>{t(detail.focus)}</Notice>}
    </>
  );
}

function Step({ item }: { readonly item: Detail["items"][number] }) {
  const { t } = useMessages(messages);
  const plain = () => t("plainHeadline", item.object, item.kind, 1);
  let Icon = ComputerIcon;
  let className = styles["row"];
  let text: string;
  switch (item.status) {
    case "done":
      Icon = CheckIcon;
      text = t("headline", item.object, item.kind, false, 1);
      break;
    case "failed":
      Icon = ErrorIcon;
      className = styles["failed"];
      text = t("stepFailed", plain());
      break;
    case "unconfirmed":
      Icon = WarningIcon;
      className = styles["unconfirmed"];
      text = t("incomplete", plain());
      break;
    case "pending":
      text = t("headline", item.object, item.kind, true, 1);
      break;
    case "queued":
    case "notRun":
      className = styles["muted"];
      text = t(item.status, plain());
      break;
  }
  return (
    <Stack role="listitem" className={className} direction="row" gap="small" align="start">
      <Icon />
      <Text className={styles["line"]}>{t("step", item.index + 1, text)}</Text>
    </Stack>
  );
}

function MacuseDetail({ call }: { readonly call: ToolCall | NestedCall }) {
  const { t } = useMessages(messages);
  const detail = detailOf(call, t);
  const { target, facts, image, items } = detail;
  const context = [target, facts, image?.metadata].filter(Boolean).join(" · ");
  return (
    <Stack align="stretch" gap="small" className={styles["panel"]}>
      {context !== "" && (
        <Stack className={styles["context"]} direction="row" align="start" gap="small">
          <ComputerIcon />
          <Text className={styles["line"]}>{context}</Text>
        </Stack>
      )}
      {items.length > 0 && (
        <Stack role="list" gap="small">
          {items.map((item) => (
            <Step key={item.index} item={item} />
          ))}
        </Stack>
      )}
      <Notices detail={detail} />
    </Stack>
  );
}

function MacuseNestedDetail({ call }: { readonly call: NestedCall }) {
  return <MacuseDetail call={call} />;
}

export function macuseCard(tool: string): ToolCard {
  const nativeImages = tool === "macuse_observe" || tool === "macuse_wait";
  return {
    describe: (call) => label(call, false),
    running: (call) => label(call, true),
    description: cardDescription,
    failure: (call) => {
      const reason = failure(call);
      return reason === undefined ? undefined : messages.message(reason);
    },
    summary: (count, place) => ({
      message: messages.message("runSummary", tool, count, place),
      count,
    }),
    input: () => null,
    file,
    standalone: (args) =>
      args.kind === "cut"
        ? /"saveImagePath"\s*:\s*"(?:\s|\\(?:[fnrt]|u00(?:0[9aAcCdD]|20)))*(?:\\(?![fnrt]|u00(?:0[9aAcCdD]|20)|$)|[^"\\\s])/u.test(
            args.text,
          )
        : typeof args.value["saveImagePath"] === "string" &&
          args.value["saveImagePath"].trim() !== "",
    item: MacuseArtifactCard,
    ...(nativeImages ? {} : { detail: MacuseDetail }),
    callDetail: MacuseNestedDetail,
  };
}
