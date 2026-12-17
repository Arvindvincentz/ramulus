# Touch navigation and gestures

[简体中文](../../zh-CN/architecture/touch-gestures.md) · [Clients](clients.md) · [Verification](../engineering/verification.md)

## Starting a gesture

In New Agent, start on the empty background away from the composer. In a conversation, start on ordinary message text or the surrounding reading area. Move one finger horizontally. The same Workbench code runs in Web/H5, standalone Web and Capacitor. The available size after app zoom determines the layout. Physical screen resolution alone cannot identify the layout.

| Visible surface | Swipe right | Swipe left |
| --- | --- | --- |
| Tablet or wide Workbench, New Agent or conversation | Reveal navigation | Reveal the Inspector |
| Portrait tablet with a sheet open | Dismiss the right sheet from its surface or backdrop | Dismiss the left sheet from its surface or backdrop |
| Phone, central + page | Return to the Workbench list, keeping the draft | Open the bottom Inspector for the draft workspace |
| Phone, conversation or New Agent detail | Follow the detail back action | Open the bottom Inspector if available |
| Phone, Companion inbox | Close an exposed action | Swipe a conversation row to reveal Pin and, when available, Mark as read |
| Phone, Companion conversation | Return to the inbox and retain the draft | Open the Companion inspector |
| Phone, Workbench list | Pull an Agent card toward the Stage to drag it | Reveal card actions. In single-workspace mode pull from the right edge outside a card for the workspace Inspector |
| Phone, More | Stay in More | Stay in More |
| Phone, Plans overview and History | Move to the previous section if present | Move to the next section if present |
| Onboarding body | Previous step | Next step |

Use the panel buttons, back button, bottom navigation, step controls or row menus for the same tasks. An open phone Inspector can be expanded or dismissed vertically using its handle. Swipe right across its backdrop to close it. The Workbench list supports pull-to-refresh at the top. The keyboard dismissal gesture follows the keyboard preference, visibility and selection rules of the conversation.

## Layout and ownership

- **Wide, at least 1040 px.** Both docks can stay open. When the requested dock is already shown, a reading-area swipe can dismiss the opposite dock. Swipe outward on a dock to dismiss that dock.
- **Medium dock, 860–1039 px.** Opening a dock gives it priority. The other dock yields while the wider layout retains its saved preference.
- **Medium sheet, 720–859 px.** One sheet and its backdrop track the finger. Dismiss the open sheet before opening the other. Docks and bottom panels show a direction cue during a swipe so the content keeps its width until release. Reduced motion uses the cue in place of large moving previews.
- **Phone, below 720 px or at most 900 × 500 px in short landscape.** A Hub owns its visible content. More cannot reveal a covered tab or its Inspector. The + page has its own draft target. The detail back action honors the return tab, the Plans overview and destination-specific navigation. Plans and History reserve the center of the Stage for section changes. Settings uses left-edge back on phone and medium sheet.

A destination must supply the requested panel. Other views retain edge access where available. Dragging an editor, composer, input, button, link, selected text, code, table, horizontal scroller, action row, divider or remote canvas keeps the interaction local. Pinching and vertical scrolling have priority. The system or browser can intercept an outer edge before the Workbench sees any event.

## Recognition and cancellation

All distances below use viewport CSS pixels. Left and right refer to the direction of the finger. The edge intervals describe the fallback for surfaces without a reading-area gesture.

| Runtime | Phone detail back from left | Panel edge depth |
| --- | --- | --- |
| Android Web/H5, standalone or Capacitor | 24–60 px | 60 px |
| iOS Capacitor or iOS standalone | 0–34 px | 34 px |
| Other browsers including iOS browser tabs | 20–48 px | 48 px |

The lower bound for phone back also applies on reading surfaces. A visible non-phone rail extends the left panel start area to 36 px past the rail if that is wider. For iOS native or standalone back, a horizontal scroller within 2 px of its origin can yield. Dedicated locks always win.

1. Classify the starting element. After more than 8 px horizontally and a horizontal-to-vertical ratio above 1.25, choose one action. Vertical dominance beyond 10 px abandons the candidate. A reversal retracts the preview without switching actions.
2. For panels and + return, release beyond 52 px, or beyond 28 px with directional speed above 0.45 px/ms. Detail back takes 36% of viewport width, Settings takes 34%. Both also accept a rightward flick faster than 0.45 px/ms over 48 px. Section changes require 56 px. Onboarding requires more than 68 px and a ratio above 1.4.
3. A second touch, cancellation, window blur, resize or change of the owning view clears shell feedback. A touch stream that takes over after pointer down owns its own end and cancellation. This avoids cancelling a valid touch when the browser retires its matching pointer.

## Lists, long presses and remote input

- Hold a finger or pen on message text in an Agent or Companion conversation to use system text selection. In an Agent conversation, tap a sent bubble to show its actions. Completed replies show their actions below the text. Use **More actions** to quote the message or copy context through that turn.
- On list rows, stationary presses normally open a menu after 420 ms, or 460 ms on draggable rows. A quick pull toward the Stage starts a directional drag. Holding for 140 ms on directional rows or 240 ms on open tabs enables a drag in other directions. Stage tabs have their own shorter delay. A leftward action tray still takes priority on cards and open tabs. An already open tray accepts the return swipe.
- A full swipe of at least 55% of the row width may invoke the outermost enabled action. Use a shorter swipe to inspect the choices. Cancellation never commits the action.
- The original release after a long press cannot activate the menu under the finger. A new press or keyboard activation works immediately. On a cancelled or rejected drop the temporarily hidden origin returns if the user is still in the same context. A successful drop keeps its result.
- A remote browser touch over 8 px loses tap eligibility for the rest of the contact, including when it returns to the start. Scrolling, panning, pinching and cancellation must never append a remote tap. The Computer viewer and terminal retain their dedicated input models.

## Implementation and regression checks

[Shell policy](../../../packages/workbench-ui/src/shell/swipe.ts) resolves the direction. [Shell](../../../packages/workbench-ui/src/shell/Shell.tsx) owns the input stream, visual feedback and existing navigation actions. Mark only safe reading surfaces with `data-shell-swipe="reading"`. Reserve local gesture handlers with `data-gesture-lock="horizontal"` or `data-gesture-lock="all"`. Keep layout reads behind the axis decision. [Single-touch helpers](../../../packages/workbench-ui/src/ui/single-touch.ts) guard contact lifetimes and compatibility clicks. [Touch drag](../../../packages/workbench-ui/src/shell/touch-drag.ts) coordinates drop acceptance and restoration.

Run the focused checks from the repository root.

```sh
pnpm --filter @ramulus/workbench-ui exec vitest run src/shell/swipe.test.ts src/shell/responsive.test.tsx src/shell/touch-drag-split.test.tsx src/ui/gestures.test.tsx src/onboarding/Onboarding.test.tsx src/workbench/browser/BrowserView.test.tsx --maxWorkers=1
pnpm --filter @ramulus/workbench-ui typecheck
pnpm --filter @ramulus/i18n test
```

For a rendered check use an isolated Host and Dev H5. Supply touch events, record the visible tab and panel before, during and after release, and check for unexpected requests. Test light and dark themes with and without reduced motion.

1. At 800 × 1200 and 820 × 1180, type a draft. From the blank area around y=290, swipe from x=236 to 513, dismiss, then swipe from x=545 to 268. Check the draft after closing both panels. Repeat with vertical movement, reversal, cancellation, a second finger and the composer as origin.
2. At 860 × 640 and 1024 × 640 switch docks. At 1180 × 820 and 1440 × 900 exercise both docks, split panes and resize across thresholds. Confirm the dock state and access to menus.
3. At 390 × 844 and 844 × 390 check +, conversation, More and Plans. Select a different workspace for + and check the Inspector. Switch back to the draft. Verify long-press release after an 18 px left swipe on the same card, then try a fresh menu tap. Cancel a drag from the scrolled list and the open-tabs sheet.
4. On a populated fixture verify onboarding, list actions, pull-to-refresh and local controls. Use a fake remote input sink to assert the exact click count after scroll, pinch and cancel. Separately check native system back, WebKit edge delivery, keyboard, haptics and real remote input on the target runtimes. Browser emulation alone cannot establish those behaviors.
