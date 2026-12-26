import { Button } from "@/components/ui/button";
import {
  Combobox, ComboboxContent, ComboboxItem, ComboboxTrigger, ComboboxValue,
} from "@/components/ui/combobox";
import type { ModelInfo } from "../../protocol/messages";
import { expandedDisplayName } from "../../shared/model-catalog";
import type { PaneShell } from "../lib/client-store";
import { useStore } from "../store";

export function ComposerModelPicker({
  pane,
  model,
  pickerModels,
  readOnly,
  blockedReasonId,
}: {
  pane: PaneShell;
  model: ModelInfo | undefined;
  pickerModels: ModelInfo[];
  readOnly: boolean;
  blockedReasonId: string;
}) {
  const { post } = useStore();
  return (
    <Combobox
      items={(model ? [model, ...pickerModels.filter((m) => m.id !== model.id)] : pickerModels)
        .map((m) => ({ value: m.id, label: expandedDisplayName(m) }))}
      // The one case where the model control does freeze: with the
      // provider gone so is its catalog, so there is nothing to switch
      // to that the host could honor.
      disabled={readOnly}
      // The row's id, not the session's: a session persisted under a
      // wire id (`claude-opus-5`) is served by the alias row that
      // covers it (`opus`), and a value matching no item leaves the
      // trigger rendering the raw id instead of the label.
      value={model?.id ?? pane.summary.model}
      onValueChange={(value) => post({ t: "set-model", id: pane.summary.id, model: value as string })}
    >
      <ComboboxTrigger
        size="sm"
        className="min-w-0 shrink truncate"
        aria-label="Model"
        // Never disabled. `Query.setModel` retargets the live session
        // (see claude-provider.ts), so a switch mid-conversation takes
        // effect on the next turn rather than being silently recorded —
        // there is nothing to freeze and no reason to explain — except
        // when the provider itself is unavailable, see `disabled` above.
        aria-describedby={readOnly ? blockedReasonId : undefined}
        render={<Button variant="ghost" />}
      >
        <ComboboxValue className="truncate" />
      </ComboboxTrigger>
      {/* The popup defaults to the trigger's width with the overflow
          hidden, and this trigger shrinks to fit a 300px sidebar — so
          a name like "Default (recommended)" gets cut mid-word. Size
          to the content instead, floored at the trigger and capped at
          what the viewport actually has. A search box up top is what
          makes a long OpenCode catalog navigable without hiding
          anything — hiding rows happens only in the New session dialog. */}
      <ComboboxContent
        className="w-auto min-w-(--anchor-width) max-w-(--available-width)"
        placeholder="Search models…"
      >
        {(item: { value: string; label: string }) => (
          <ComboboxItem
            key={item.value}
            value={item.value}
            className="pr-1.5 pl-6 [&>span:last-child]:right-auto [&>span:last-child]:left-1.5"
          >
            {item.label}
          </ComboboxItem>
        )}
      </ComboboxContent>
    </Combobox>
  );
}
