import { Button, Stack } from "@earendil-works/elanor-react";
import type { InputOf, ThingId } from "@earendil-works/pi-roam/v1";
import {
  type Action,
  CheckRow,
  ErrorLine,
  InputRow,
  type MakeProps,
  PickRow,
  RowHeading,
  RowList,
  RowNote,
  SwitchRow,
  type ThingSettingsProps,
  useAction,
  useMakeState,
  useMessages,
  useOverriddenStart,
  ValueRow,
} from "@earendil-works/pi-roam/v1/web";
import {
  Fragment,
  type ReactElement,
  startTransition,
  useMemo,
  useOptimistic,
  useRef,
  useState,
} from "react";
import {
  applySettingsChange,
  DEFAULT_MACUSE_SETTINGS,
  editIdleTimeoutDraft,
  effectiveDisabledTools,
  formatIdleTimeoutInput,
  MACUSE_DIRECT_TOOLS,
  MACUSE_RECORDING_TOOLS,
  MacuseSettingsKind,
  type MacuseSettingsState,
  type MacuseToolName,
  modeToPermissionPrompts,
  normalizeDisabled,
  parseIdleTimeoutInput,
  type PermissionPromptMode,
  permissionPromptsToMode,
  SETTINGS_READ,
  type SettingsUpdate,
  settleIdleTimeoutDraft,
} from "./settings-contract.ts";
import { messages } from "./messages.ts";

export { SETTINGS_READ };

type SettingsProps = ThingSettingsProps<typeof MacuseSettingsKind, typeof SETTINGS_READ>;
type SettingsMakeProps = MakeProps<InputOf<typeof MacuseSettingsKind>>;
type SettingsEdit = SettingsProps["held"]["can"]["edit"];
type SettingsActionMap = Record<MacuseToolName | "idleTimeoutMs" | "permissionPrompts", Action>;

const TOOL_LABELS = {
  macuse_list: ["toolList", "toolListNote"],
  macuse_observe: ["toolObserve", "toolObserveNote"],
  macuse_act: ["toolAct", "toolActNote"],
  macuse_wait: ["toolWait", "toolWaitNote"],
  macuse_reset: ["toolReset", "toolResetNote"],
  macuse_record_start: ["toolRecordStart", "toolRecordStartNote"],
  macuse_record_status: ["toolRecordStatus", "toolRecordStatusNote"],
  macuse_record_stop: ["toolRecordStop", "toolRecordStopNote"],
} as const;

function RowError({ text }: { readonly text: string | undefined }): ReactElement | null {
  if (text === undefined) {
    return null;
  }
  return (
    <li>
      <ErrorLine text={text} />
    </li>
  );
}

function ToolGroup({
  group,
  heading,
  tools,
  disabled,
  actions,
  onToggle,
  row: Row,
}: {
  readonly group: "direct" | "recording";
  readonly heading: string;
  readonly tools: readonly MacuseToolName[];
  readonly disabled: readonly MacuseToolName[];
  readonly actions?: SettingsActionMap | undefined;
  readonly onToggle: ((tool: MacuseToolName, on: boolean) => void) | undefined;
  readonly row: typeof CheckRow | typeof SwitchRow;
}): ReactElement {
  const { t } = useMessages(messages);
  const recordStopOff = disabled.includes("macuse_record_stop");
  const effectiveDisabled = effectiveDisabledTools(disabled);
  return (
    <>
      <RowHeading>{heading}</RowHeading>
      <RowList data={{ "data-macuse-group": group }}>
        {tools.map((tool) => {
          const [labelKey, noteKey] = TOOL_LABELS[tool];
          const action = actions?.[tool];
          const requiresStop = tool === "macuse_record_start" && recordStopOff;
          return (
            <Fragment key={tool}>
              <Row
                checked={!effectiveDisabled.includes(tool)}
                data={{ "data-macuse-setting": tool }}
                description={t(requiresStop ? "toolRecordStartRequiresStop" : noteKey)}
                disabled={action?.pending === true || requiresStop}
                label={t(labelKey)}
                {...(onToggle === undefined || requiresStop
                  ? {}
                  : { onChange: (on: boolean) => onToggle(tool, on) })}
              />
              <RowError text={action?.error} />
            </Fragment>
          );
        })}
      </RowList>
    </>
  );
}

function IdleTimeoutRow({
  value,
  draft,
  onDraftChange,
  onCommit,
  action,
  editable,
  live,
}: {
  readonly value: number | null;
  readonly draft: string;
  readonly onDraftChange: (next: string) => void;
  readonly onCommit: ((next: number | null) => void) | undefined;
  readonly action?: Action | undefined;
  readonly editable: boolean;
  readonly live: boolean;
}): ReactElement {
  const { t } = useMessages(messages);
  const parsed = parseIdleTimeoutInput(draft);
  const changed = parsed.ok && parsed.value !== value;
  const errorText = parsed.ok ? action?.error : t("idleTimeoutInvalid");

  if (!editable || onCommit === undefined) {
    let displayValue: string;
    if (value === null) {
      displayValue = t("idleTimeoutDefaultValue");
    } else if (value === 0) {
      displayValue = t("idleTimeoutDisabledValue");
    } else {
      displayValue = t("idleTimeoutValue", value);
    }
    return (
      <ValueRow
        data={{ "data-macuse-setting": "idleTimeoutMs" }}
        description={t("idleTimeoutMsNote")}
        label={t("idleTimeoutMs")}
        value={displayValue}
      />
    );
  }

  const submit = (): void => {
    if (parsed.ok && changed && action?.pending !== true) {
      onCommit(parsed.value);
    }
  };

  return (
    <>
      <InputRow
        data={{ "data-macuse-setting": "idleTimeoutMs" }}
        description={t("idleTimeoutMsNote")}
        label={t("idleTimeoutMs")}
        onChange={onDraftChange}
        placeholder={t("idleTimeoutPlaceholder")}
        value={draft}
        {...(live ? { onSubmit: submit } : {})}
        end={
          live && (action?.pending === true || changed) ? (
            <Button
              density="compact"
              disabled={!parsed.ok}
              hierarchy="secondary"
              onClick={submit}
              pending={action?.pending === true}
            >
              {t("save")}
            </Button>
          ) : null
        }
      />
      <RowError text={errorText} />
    </>
  );
}

function SettingsFields({
  values,
  idleDraft,
  onIdleDraftChange,
  onUpdate,
  actions,
  busy,
  editable,
  live,
  row: Row = SwitchRow,
}: {
  readonly values: MacuseSettingsState;
  readonly idleDraft: string;
  readonly onIdleDraftChange: (next: string) => void;
  readonly onUpdate: ((change: SettingsUpdate) => void) | undefined;
  readonly actions?: SettingsActionMap | undefined;
  readonly busy: boolean;
  readonly editable: boolean;
  readonly live: boolean;
  readonly row?: typeof CheckRow | typeof SwitchRow;
}): ReactElement {
  const { t } = useMessages(messages);
  const promptAction = actions?.permissionPrompts;
  const promptOptions = useMemo(
    () => [
      { value: "default" as const, label: t("permissionPromptsDefault") },
      { value: "on" as const, label: t("permissionPromptsOn") },
      { value: "off" as const, label: t("permissionPromptsOff") },
    ],
    [t],
  );

  return (
    <Stack align="stretch" aria-busy={busy} data-macuse-settings="" gap="xxSmall">
      <RowNote data={{ "data-macuse-note": "locality" }}>{t("settingsNote")}</RowNote>

      <ToolGroup
        actions={actions}
        disabled={values.disabled}
        group="direct"
        heading={t("groupDirectTools")}
        onToggle={onUpdate === undefined ? undefined : (tool, on) => onUpdate({ tool, on })}
        row={Row}
        tools={MACUSE_DIRECT_TOOLS}
      />

      <ToolGroup
        actions={actions}
        disabled={values.disabled}
        group="recording"
        heading={t("groupRecordingTools")}
        onToggle={onUpdate === undefined ? undefined : (tool, on) => onUpdate({ tool, on })}
        row={Row}
        tools={MACUSE_RECORDING_TOOLS}
      />

      <RowHeading>{t("groupRuntime")}</RowHeading>
      <RowList data={{ "data-macuse-group": "runtime" }}>
        <IdleTimeoutRow
          action={actions?.idleTimeoutMs}
          draft={idleDraft}
          editable={editable}
          live={live}
          onCommit={
            onUpdate === undefined ? undefined : (idleTimeoutMs) => onUpdate({ idleTimeoutMs })
          }
          onDraftChange={onIdleDraftChange}
          value={values.idleTimeoutMs}
        />
        <PickRow<PermissionPromptMode>
          data={{ "data-macuse-setting": "permissionPrompts" }}
          description={t("permissionPromptsNote")}
          label={t("permissionPrompts")}
          options={promptOptions}
          pending={promptAction?.pending === true}
          presentation="dropdown"
          value={permissionPromptsToMode(values.permissionPrompts)}
          {...(onUpdate === undefined
            ? {}
            : {
                onPick: (mode: PermissionPromptMode) => {
                  onUpdate({ permissionPrompts: modeToPermissionPrompts(mode) });
                },
              })}
        />
        <RowError text={promptAction?.error} />
      </RowList>
    </Stack>
  );
}

function LiveSettings({
  held,
  edit,
}: {
  readonly held: SettingsProps["held"];
  readonly edit: SettingsEdit;
}): ReactElement {
  const committed: MacuseSettingsState = {
    disabled: held.data.disabled,
    idleTimeoutMs: held.data.idleTimeoutMs,
    permissionPrompts: held.data.permissionPrompts,
  };
  const actions: SettingsActionMap = {
    macuse_list: useAction(held),
    macuse_observe: useAction(held),
    macuse_act: useAction(held),
    macuse_wait: useAction(held),
    macuse_reset: useAction(held),
    macuse_record_start: useAction(held),
    macuse_record_status: useAction(held),
    macuse_record_stop: useAction(held),
    idleTimeoutMs: useAction(held),
    permissionPrompts: useAction(held),
  };

  const [shown, guess] = useOptimistic(committed, applySettingsChange);
  const [idleDraft, setIdleDraft] = useState<string | undefined>(undefined);
  const inFlightRef = useRef(new Set<keyof SettingsActionMap>());
  const committedText = formatIdleTimeoutInput(committed.idleTimeoutMs);
  const visibleIdleDraft = idleDraft ?? committedText;

  const runOptimistic = (
    key: keyof SettingsActionMap,
    change: SettingsUpdate,
    call: Parameters<Action["run"]>[0],
  ): void => {
    const action = actions[key];
    if (inFlightRef.current.has(key) || action.pending) {
      return;
    }
    inFlightRef.current.add(key);
    const save = action.run(call).finally(() => {
      inFlightRef.current.delete(key);
    });
    startTransition(async () => {
      guess(change);
      await save;
    });
  };

  const handleUpdate =
    edit === undefined
      ? undefined
      : (change: SettingsUpdate): void => {
          if ("tool" in change) {
            runOptimistic(change.tool, change, (ctx) => edit.switchTool(change, ctx));
            return;
          }
          const { idleTimeoutMs, permissionPrompts } = change;
          if (
            idleTimeoutMs !== undefined &&
            !inFlightRef.current.has("idleTimeoutMs") &&
            !actions.idleTimeoutMs.pending
          ) {
            const submitted = visibleIdleDraft;
            inFlightRef.current.add("idleTimeoutMs");
            actions.idleTimeoutMs
              .run((ctx) => edit.configure({ idleTimeoutMs }, ctx))
              .then((result) => {
                if (result.kind === "done") {
                  setIdleDraft((cur) => settleIdleTimeoutDraft(cur, submitted));
                }
              })
              .finally(() => {
                inFlightRef.current.delete("idleTimeoutMs");
              })
              .catch(() => undefined);
          }
          if (permissionPrompts !== undefined) {
            runOptimistic("permissionPrompts", { permissionPrompts }, (ctx) =>
              edit.configure({ permissionPrompts }, ctx),
            );
          }
        };

  return (
    <SettingsFields
      actions={actions}
      busy={Object.values(actions).some((action) => action.pending)}
      editable={edit !== undefined}
      idleDraft={visibleIdleDraft}
      live
      onIdleDraftChange={(next) => {
        setIdleDraft(
          editIdleTimeoutDraft(
            next,
            committedText,
            inFlightRef.current.has("idleTimeoutMs") || actions.idleTimeoutMs.pending,
          ),
        );
      }}
      onUpdate={handleUpdate}
      values={shown}
    />
  );
}

export function MacuseSettings({ held, readOnly, thing }: SettingsProps): ReactElement {
  const edit = readOnly ? undefined : held.can.edit;
  return <LiveSettings edit={edit} held={held} key={thing} />;
}

function MakeForm({
  blocked,
  onState,
  prefill,
  start,
}: SettingsMakeProps & { readonly start: MacuseSettingsState }): ReactElement {
  const { t } = useMessages(messages);
  const [values, setValues] = useState<MacuseSettingsState>(() => ({
    disabled: normalizeDisabled(prefill?.disabled ?? start.disabled),
    idleTimeoutMs:
      prefill?.idleTimeoutMs === undefined ? start.idleTimeoutMs : prefill.idleTimeoutMs,
    permissionPrompts:
      prefill?.permissionPrompts === undefined
        ? start.permissionPrompts
        : prefill.permissionPrompts,
  }));
  const [idleDraft, setIdleDraft] = useState<string>(() =>
    formatIdleTimeoutInput(values.idleTimeoutMs),
  );
  useMakeState(onState, () => {
    const parsedIdle = parseIdleTimeoutInput(idleDraft);
    return parsedIdle.ok
      ? { kind: "ready", input: { ...values, idleTimeoutMs: parsedIdle.value } }
      : { kind: "missing", line: t("idleTimeoutInvalid") };
  }, [values, idleDraft, t]);

  return (
    <SettingsFields
      busy={blocked}
      editable={!blocked}
      idleDraft={idleDraft}
      live={false}
      onIdleDraftChange={(next) => {
        setIdleDraft(next);
        const parsed = parseIdleTimeoutInput(next);
        if (parsed.ok) {
          setValues((current) => ({ ...current, idleTimeoutMs: parsed.value }));
        }
      }}
      onUpdate={
        blocked
          ? undefined
          : (change) => {
              setValues((current) => applySettingsChange(current, change));
            }
      }
      row={CheckRow}
      values={values}
    />
  );
}

function FromOverridden({
  thing,
  ...props
}: SettingsMakeProps & { readonly thing: ThingId }): ReactElement | null {
  const { start } = useOverriddenStart(
    MacuseSettingsKind,
    props.workspace,
    thing,
    SETTINGS_READ,
    (data): MacuseSettingsState => ({
      disabled: data.disabled,
      idleTimeoutMs: data.idleTimeoutMs,
      permissionPrompts: data.permissionPrompts,
    }),
    DEFAULT_MACUSE_SETTINGS,
  );
  if (start === undefined) {
    return null;
  }
  return <MakeForm {...props} start={start} />;
}

export function MacuseSettingsMake({
  overrides,
  ...props
}: SettingsMakeProps): ReactElement | null {
  if (overrides === undefined) {
    return <MakeForm {...props} start={DEFAULT_MACUSE_SETTINGS} />;
  }
  return <FromOverridden {...props} key={overrides} thing={overrides} />;
}
