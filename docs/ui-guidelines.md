# UI guidelines

Terret's desktop client follows these. New UI should match them, and the polish pass before a release checks against them.

## Philosophy

- **[Apple Human Interface Guidelines](https://developer.apple.com/design/human-interface-guidelines/), without Liquid Glass.** Clarity, deference to content, and consistent hierarchy; no translucent glass materials, heavy blur or decorative depth. The macOS guidance is the closest match for a desktop app; adapt it to Windows conventions where they differ (window controls, keyboard shortcuts with Ctrl).
- **Minimal and calm.** Show what matters now; put the rest one click away. Prefer quiet rows and chips over cards and banners. No decoration that doesn't carry information.
- **Windows only**, light and dark themes, both first-class.
- **Each CLI, faithfully.** Build native controls for features that change what the agent can do or what the person gets. Give each shared feature one control. Show controls for harness-specific features only in sessions that support them. Use **Open in CLI** for sign-in, setup and remaining CLI-only commands.

## Specifics

- **Color.** Use the color tokens from `apps/client/src/renderer/ui/palettes.css` for app surfaces, text and status colors, and never raw colors, so every theme applies. A theme needs light and dark colors that pass `apps/client/test/palettes.test.ts`. The optional **Harness colors** switch gives each harness's chats its own accent and prompt bubble. Finished replies have no glyph. Appearance settings also offer the default accent, presets and custom hex.
- **Accent and actions.** Reserve the accent for links in message text, Send and Stop, selection, checkmarks, switches, focus rings, and a view's one prominent action. The shared working indicator uses the accent as a status color. Quiet buttons use the primary label color with a soft fill on hover and press. Progress and request decoration use label and separator colors. Menu triggers show a chevron. The composer shows the model in label color and the effort in gray. The effort track, Add menu, and Plan and Goal indicators use the label and gray colors. The selected effort stop and switches can use the accent. With Harness colors on, these accent roles use the chat's harness palette. In the sidebar, each solo or team member's working indicator uses its own harness accent. Apply that accent to the indicator itself so the row's focus ring and selection keep the app palette.
- **Popup layers.** Popovers fit the window and use one scroll surface. Dismissal checks the anchor and the popup. Escape closes the innermost popup and returns focus to its trigger. Opening a sheet closes the shell popups. A chat-owned portal carries the chat's harness palette when Harness colors is on. Sheets and their popups use the app palette.
- **Focus:** exactly **one** focus ring per control. Compound inputs like the composer show a single ring around the whole field, not one on the inner text area as well.
- **Segmented controls** divide into equal parts that fill the control edge to edge.
- **Alignment:** headers line up with the content beneath them (for example, the sidebar's header and its list share the same left edge and padding).
- **Typography and spacing:** use the font tokens, so the font settings apply (`--font-reply` for what agents write). Use the existing type scale and spacing tokens; keep line lengths comfortable in transcripts.
- **Status and presence:** small dots or short text, never large colored blocks. Warnings are short, plain sentences next to what they concern.
- **Transcript disclosures.** Use gray or label color for the turn and tool-group summaries. While a turn runs, put the working indicator on the activity line. Announce changes such as a turn finishing or an approval arriving in the selected transcript's polite status region.
- **Screens, panels and pop-ups:** a place people come back to, such as Schedules, is a screen in the center, registered in `SCREENS`. Details of what it lists open in the panel on the right. Short tasks, confirmations, Settings and Search are sheets.
- **Lists, boards and the panel:** collections are lists of quiet rows (a status dot, a title, one line of detail). Work that moves through stages is a board with one column per stage. Selecting a row or card opens its details in the panel on the right; rows never expand inline into whole pages. Inside the panel, put the actions first and each section after, with a small secondary heading and tappable rows that lead somewhere.
- **Settings behind a menu:** choices that rarely change (Planning, where agents work, Stop) live in a "More" (⋯) menu, not as permanent controls. Headers show the work: a title, compact avatars with presence, and that menu.
- **One home per thing:** each piece of information has one place. Tasks live in Tasks, threads in Threads, decisions in the Action Center (a proposed plan sits with the tasks it creates). Cross-link instead of repeating.
- **Menus** highlight only the current choice until the pointer or keyboard moves.
- **Reuse the primitives** in `apps/client/src/renderer/ui/` (sheets, popovers, buttons, segmented controls) before adding new ones.
- **Check light and dark** before each release, and look at the other themes when a change adds a surface or a status color. Capture each harness's chats in light and dark with Harness colors on and off. Check the Terret palette when home or team views change.
