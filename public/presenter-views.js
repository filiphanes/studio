/**
 * Presenter live-record views: how a presenter derives its linkable values (`fields`) and its on-air
 * state (`visible`) from its live record. Shared by the presenter owners (createPresenter({ fields,
 * visible }), e.g. for config.<id>.targets) and OGraf's source links (ext/ograf), so each derivation
 * exists once. Nothing here touches the bus, the DOM or the filesystem — both browser panels and
 * Node backends can import the same rules.
 *
 * `fields(live)` returns one value per linkable name; those names are the descriptor's `values` in
 * ext/ograf/presenters.js (whose `aliases` map graphic field names onto them).
 */
export const PRESENTER_VIEWS = {
  lyrics: {
    fields: (live) => ({ text: live?.text ?? '', title: live?.title ?? '', section: live?.name ?? '' }),
    visible: (live) => !!live && !live.blank && live.index >= 0 && !!live.text,
  },
  bible: {
    fields: (live) => ({
      text: (live?.verses ?? []).map((v) => v.text).join(' '),
      ref: live?.ref ?? '',
      translation: live?.translation ?? '',
      text2: (live?.verses2 ?? []).map((v) => v.text).join(' '),
      ref2: live?.ref2 ?? '',
    }),
    visible: (live) => !!live && !live.blank && !!live.verses?.length,
  },
};
