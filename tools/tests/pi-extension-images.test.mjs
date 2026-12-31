import assert from "node:assert/strict";
import nodeTest from "node:test";
import {
  canRestoreMacuseImages,
  restoreMacuseImages,
  retainMacuseOriginals,
} from "../../lib/pi-images.mjs";
import {
  imageBlock,
  imageFixture,
  resizedFixture,
  text,
  textBlock,
} from "./pi-extension-images.test-support.mjs";
import { renderCard } from "./pi-tool-cards.test-support.mjs";
import { pick } from "./pi-test-values.test-support.mjs";

for (const toolName of /** @type {const} */ (["macuse_observe", "macuse_act", "macuse_reset"])) {
  nodeTest(
    `${toolName} sanitizes terminal controls even without well-formed result details`,
    () => {
      const payload = "Fixture\x1b[31m\x1b]52;c;unsafePayload\x07\u0085";
      for (const details of [undefined, null, { macuse: "invalid" }, { macuse: {} }]) {
        const result = {
          content: [
            {
              type: "text",
              text: [payload, ...Array.from({ length: 10 }, (_, i) => `AX row ${i}`)].join("\n"),
            },
          ],
          details,
          isError: false,
        };
        const args = { app: payload, safetyNote: payload };
        const collapsed = renderCard(toolName, args, result);
        const expanded = renderCard(toolName, args, result, { expanded: true });
        for (const card of [collapsed, expanded]) {
          assert.match(card, /Fixture/);
          assert.doesNotMatch(card, /unsafePayload|\x1b\[31m|\u0085/);
        }
        assert.doesNotMatch(collapsed, /AX row 9/);
        assert.match(expanded, /AX row 9/);
      }
    },
  );
}

nodeTest("restoration targets only vision-capable Responses APIs", () => {
  const { model } = imageFixture();
  for (const api of ["openai-responses", "openai-codex-responses", "azure-openai-responses"]) {
    assert.equal(canRestoreMacuseImages({ ...model, api }), true, api);
  }
  for (const other of [
    { ...model, input: ["text"] },
    { id: model.id, api: model.api },
    ...["anthropic-messages", "google-generative-ai", "openai-completions"].map((api) =>
      Object.assign({}, model, { api }),
    ),
    undefined,
    null,
  ]) {
    assert.equal(canRestoreMacuseImages(other), false);
  }
});

nodeTest(
  "Responses restores matching results without changing omitted, foreign, or edited content",
  () => {
    const { original, unchanged, message, model, output } = imageFixture();
    const retained = new Map([["call_one", message]]);
    const expected = [textBlock("Observed"), imageBlock(original), imageBlock(unchanged)];
    for (const type of ["function_call_output", "custom_tool_call_output"]) {
      const input = [
        { type, call_id: "call_one", output },
        { type, call_id: "foreign", output },
      ];
      const payload = { input };
      const before = structuredClone(payload);
      const restored = restoreMacuseImages(payload, retained, model);
      assert.deepEqual(pick(restored, "input", 0, "output"), expected);
      assert.deepEqual(pick(restored, "input", 1), input[1]);
      assert.deepEqual(payload, before);
    }

    const call = { type: "function_call_output", call_id: "call_one", output };
    const payload = { input: [call] };
    assert.equal(restoreMacuseImages(payload, new Map(), model), undefined);
    assert.equal(restoreMacuseImages(payload, retained, { ...model, input: ["text"] }), undefined);
    assert.equal(
      restoreMacuseImages(payload, retained, { ...model, api: "openai-completions" }),
      undefined,
    );
    assert.equal(
      restoreMacuseImages(
        {
          input: [
            {
              ...call,
              output: [textBlock("Observed"), imageBlock(original), imageBlock(unchanged)],
            },
          ],
        },
        retained,
        model,
      ),
      undefined,
    );
    for (const changed of [
      output.slice(0, 1),
      output.slice(0, 2),
      [textBlock("redacted"), ...output.slice(1)],
      output.map((block) => Object.assign({}, block, { untrusted: true })),
    ]) {
      assert.equal(
        restoreMacuseImages({ input: [{ ...call, output: changed }] }, retained, model),
        undefined,
      );
    }
  },
);

nodeTest(
  "retained originals restore distinct image positions and captions after serialization",
  async () => {
    const { original: wide, preview, note, unchanged, model, message } = imageFixture();
    const { original: tall, preview: tallPreview, note: tallNote } = await resizedFixture(16, 2600);
    message.content = [
      text("Before"),
      preview,
      text(note),
      text("After"),
      text("After"),
      unchanged,
      tallPreview,
      text(tallNote),
      text("Footer"),
    ];
    message.details = {
      macuse: {
        originalContent: [
          text("Before"),
          wide,
          text("After"),
          text("After"),
          unchanged,
          tall,
          text("Footer"),
        ],
      },
    };
    await retainMacuseOriginals(message);
    const serialized = JSON.stringify(message);
    for (const picture of [wide, tall, unchanged]) {
      assert.equal(serialized.split(picture.data).length - 1, 1);
    }
    const saved = structuredClone(message);
    await retainMacuseOriginals(saved);
    const retained = new Map([["call_one", saved]]);
    const before = textBlock("Before");
    const between = textBlock(`${note}\nAfter\nAfter`);
    const footer = textBlock(`${tallNote}\nFooter`);
    const small = imageBlock(unchanged);
    const ordered = [before, imageBlock(preview), between, small, imageBlock(tallPreview), footer];
    const grouped = [
      textBlock(`Before\n${note}\nAfter\nAfter\n${tallNote}\nFooter`),
      imageBlock(preview),
      small,
      imageBlock(tallPreview),
    ];
    /** @param {unknown[]} output */
    const restore = (output) =>
      pick(
        restoreMacuseImages(
          { input: [{ type: "function_call_output", call_id: "call_one", output }] },
          retained,
          model,
        ),
        "input",
        0,
        "output",
      );
    assert.deepEqual(restore(ordered), [
      before,
      imageBlock(wide),
      textBlock("After\nAfter"),
      small,
      imageBlock(tall),
      textBlock("Footer"),
    ]);
    assert.deepEqual(restore(grouped), [
      textBlock("Before\nAfter\nAfter\nFooter"),
      imageBlock(wide),
      small,
      imageBlock(tall),
    ]);
    for (const edited of [
      [before, imageBlock(preview), small, between, imageBlock(tallPreview), footer],
      [before, imageBlock(tallPreview), between, small, imageBlock(preview), footer],
      [...ordered, footer],
    ]) {
      assert.equal(restore(edited), undefined);
    }
  },
);

nodeTest("a caption matching the resize note survives restoration", async () => {
  const { original, preview, note, message, model } = imageFixture();
  message.details = { macuse: { originalContent: [original, text(note)] } };
  for (const content of [
    [preview, text("edited"), text(note)],
    [preview, text(note)],
    [text(note), preview, text(note)],
  ]) {
    const changed = { ...structuredClone(message), content };
    await retainMacuseOriginals(changed);
    assert.equal(pick(changed, "details", "macuse", "originalImages"), undefined);
  }
  message.content = [preview, text(note), text(note)];
  await retainMacuseOriginals(message);
  const payload = {
    input: [
      {
        type: "function_call_output",
        call_id: "call_one",
        output: [imageBlock(preview), textBlock(`${note}\n${note}`)],
      },
    ],
  };
  const retained = new Map([["call_one", message]]);
  const restored = restoreMacuseImages(payload, retained, model);
  assert.deepEqual(pick(restored, "input", 0, "output"), [imageBlock(original), textBlock(note)]);
  assert.equal(restoreMacuseImages(restored, retained, model), undefined);
});

for (const toolName of ["macuse_act", "macuse_wait"]) {
  nodeTest(`Responses restores a host-resized ${toolName} image`, async () => {
    const { message, model, output, original } = imageFixture();
    message.toolName = toolName;
    await retainMacuseOriginals(message);
    const restored = restoreMacuseImages(
      { input: [{ type: "function_call_output", call_id: "call_one", output }] },
      new Map([["call_one", message]]),
      model,
    );
    assert.deepEqual(pick(restored, "input", 0, "output", 1), imageBlock(original));
  });
}
