import { FileCard, Stack, Text } from "@earendil-works/elanor-react";
import { lastName, type MessageData } from "@earendil-works/pi-roam/v1";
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
import {
  type Detail,
  detailOf,
  failure,
  file,
  labelParts,
  sanitizeInline,
  usePlainHeadline,
} from "./macuse-card-format.ts";
import styles from "./macuse-cards.module.css";
import { messages } from "./messages.ts";

const recovery = {
  wrongMac: "recoverWrongMac",
  focus: "recoverFocus",
  staleSnapshot: "recoverStaleSnapshot",
  targetNotFound: "recoverTargetNotFound",
  ambiguousTarget: "recoverAmbiguousTarget",
  targetChanged: "recoverTargetChanged",
  verificationFailed: "recoverVerificationFailed",
  alreadyRecording: "recoverAlreadyRecording",
  invalidArgument: "recoverInvalidArgument",
  sessionDetached: "recoverSessionDetached",
  timeout: "recoverTimeout",
  notSent: "recoverNotSent",
  unknown: "recoverUnknown",
  unavailable: "recoverUnavailable",
  failed: "recoverFailed",
  interrupted: "recoverInterrupted",
} as const;

function recoveryKey(detail: Detail) {
  if (detail.reason === undefined) {
    return;
  }
  return detail.waitTimeout ? "recoverWaitTimeout" : recovery[detail.reason];
}

function label(call: CardCall, running: boolean): Label {
  const { kind, object, count } = labelParts(call);
  const verb =
    !running && usePlainHeadline(call)
      ? messages.message("plainHeadline", object, kind, count)
      : messages.message("headline", object, kind, running, count);
  return object === "" ? { kind: "tool", verb } : { kind: "tool", verb, object };
}

function description(call: ToolCall): MessageData | string | undefined {
  const detail = detailOf(call);
  const recover = recoveryKey(detail);
  if (recover !== undefined) {
    return messages.message(recover);
  }
  if (detail.disconnected) {
    return detail.summary === "" ? messages.message("disconnected") : detail.summary;
  }
  if (detail.focus !== undefined) {
    return messages.message(detail.focus);
  }
  const line = [detail.target, detail.facts, detail.image?.metadata].filter(Boolean).join(" · ");
  return line === "" ? undefined : line;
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
    <FileCard.Root className={styles.card}>
      <FileCard.Icon>
        <ImageIcon />
      </FileCard.Icon>
      <FileCard.Title>
        <PathChip label={name === "" ? t("screenshot") : name} path={image.path} />
      </FileCard.Title>
      <FileCard.Description className={styles.caption}>{caption}</FileCard.Description>
    </FileCard.Root>
  );
}

function MacuseArtifactCard({ call }: { readonly call: ItemCall }) {
  const { t } = useMessages(messages);
  const detail = detailOf(call);
  if (detail.image !== undefined) {
    return (
      <Stack align="stretch" gap="small" className={styles.panel}>
        <Screenshot detail={detail} />
        <Notices detail={detail} artifact />
      </Stack>
    );
  }
  const { kind, object, count } = labelParts(call);
  const title = usePlainHeadline(call)
    ? t("plainHeadline", object, kind, count)
    : t("headline", object, kind, false, count);
  let caption: string;
  if (detail.reason !== undefined) {
    caption = [t(detail.reason), detail.target].filter(Boolean).join(" · ");
  } else if (detail.disconnected) {
    caption = detail.summary === "" ? t("disconnected") : detail.summary;
  } else {
    const summary = detail.facts === title ? "" : detail.facts;
    caption = [detail.target, summary].filter(Boolean).join(" · ");
  }
  return (
    <Stack align="stretch" gap="small" className={styles.panel}>
      <FileCard.Root className={styles.card}>
        <FileCard.Icon>
          <ComputerIcon />
        </FileCard.Icon>
        <FileCard.Title>{title}</FileCard.Title>
        <FileCard.Description className={styles.caption}>
          {caption === "" ? t("noScreenshot") : caption}
        </FileCard.Description>
      </FileCard.Root>
      <Notices detail={detail} artifact />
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
      className={error ? styles.negative : styles.warning}
    >
      {error ? <ErrorIcon /> : <WarningIcon />}
      <Text className={styles.line}>{children}</Text>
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
      {!artifact && detail.disconnected && (
        <Notice>{detail.summary === "" ? t("disconnected") : detail.summary}</Notice>
      )}
      {detail.focus !== undefined && <Notice>{t(detail.focus)}</Notice>}
    </>
  );
}

function Step({ item, live }: { readonly item: Detail["items"][number]; readonly live: boolean }) {
  const { t } = useMessages(messages);
  const muted = !item.done && !item.failed && !item.unconfirmed && !item.pending;
  let Icon = ComputerIcon;
  let className = styles.row;
  if (item.failed) {
    Icon = ErrorIcon;
    className = styles.failed;
  } else if (item.unconfirmed) {
    Icon = WarningIcon;
    className = styles.unconfirmed;
  } else if (item.done) {
    Icon = CheckIcon;
  } else if (muted) {
    className = styles.muted;
  }
  let text: string;
  if (item.pending) {
    text = t("headline", item.object, item.kind, true, 1);
  } else if (item.done) {
    text = t("headline", item.object, item.kind, false, 1);
  } else {
    text = t("plainHeadline", item.object, item.kind, 1);
  }
  if (item.failed) {
    text = t("stepFailed", text);
  } else if (item.unconfirmed) {
    text = t("incomplete", text);
  } else if (muted) {
    text = t(live ? "queued" : "notRun", text);
  }
  return (
    <Stack role="listitem" className={className} direction="row" gap="small" align="start">
      <Icon />
      <Text className={styles.line}>{t("step", item.index + 1, text)}</Text>
    </Stack>
  );
}

function MacuseDetail({ call }: { readonly call: ToolCall | NestedCall }) {
  const detail = detailOf(call);
  const { target, facts, image, items } = detail;
  const context = [target, facts, image?.metadata].filter(Boolean).join(" · ");
  const live = call.status === "running" || call.status === "pending" || call.status === "parked";
  return (
    <Stack align="stretch" gap="small" className={styles.panel}>
      {context !== "" && (
        <Stack className={styles.context} direction="row" align="start" gap="small">
          <ComputerIcon />
          <Text className={styles.line}>{context}</Text>
        </Stack>
      )}
      {items.length > 0 && (
        <Stack role="list" gap="small">
          {items.map((item) => (
            <Step key={item.index} item={item} live={live} />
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
    description,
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
        ? /"saveImagePath"\s*:\s*"\s*[^"\s]/u.test(args.text)
        : typeof args.value.saveImagePath === "string" && args.value.saveImagePath.trim() !== "",
    item: MacuseArtifactCard,
    ...(nativeImages ? {} : { detail: MacuseDetail }),
    callDetail: MacuseNestedDetail,
  };
}
