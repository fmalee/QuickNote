export { default as DocHeaderBar } from './DocHeaderBar.vue';
export { default as DocPropertiesPopover } from './DocPropertiesPopover.vue';
export { default as EditorConflictBanner } from './EditorConflictBanner.vue';
export { default as EditorMergeView } from './EditorMergeView.vue';
export { default as EditorTabBar } from './EditorTabBar.vue';
export { default as ExportPdfModal } from './ExportPdfModal.vue';
export { default as InboxBloatBanner } from './InboxBloatBanner.vue';
export { default as InboxExtractModal } from './InboxExtractModal.vue';
export { default as MarkdownEditor } from './MarkdownEditor.vue';
export {
  appendExternalContextMenuItems,
  buildExternalContextMenuItems,
  buildExternalRunArgs,
  EXTERNAL_ACTION_SPECS,
  type ExternalActionFeedback,
  type ExternalActionSpec,
  type PendingExternalUnsavedConfirm,
  isExternalActionId,
  useExternalActions,
} from './useExternalActions';
export {
  DEFAULT_INBOX_BLOAT_THRESHOLD_LINES,
  DEFAULT_RECOVERY_DEBOUNCE_MS,
  DEFAULT_UNTITLED_TITLE,
  MAX_CLOSED_STACK_SIZE,
  UNTITLED_TAB_KEY_PREFIX,
  type EditorConflictState,
  type EditorSaveStatus,
  type EditorScrollTarget,
  type EditorTab,
  type PendingCloseConfirm,
  isUntitledTab,
  needsExternalFrontmatterConfirm,
  type OpenNoteOptions,
  useEditorTabsStore,
} from './store';
export {
  createMarkdownIndentCommand,
  createMarkdownOutdentCommand,
  DEFAULT_INDENT_CONFIG,
  detectNonMarkdownIndentUnit,
  type IndentConfig,
  isLineInFencedCodeBlock,
} from './extensions/markdownIndent';
export {
  TODO_LINE_RE,
  todoBackspaceCommand,
  todoCheckboxPlugin,
  TodoCheckboxWidget,
  todoEnterCommand,
  toggleTodoCommand,
} from './extensions/markdownTodo';
export {
  EDITOR_FORMAT_ACTION_IDS,
  executeEditorFormatAction,
  formatBlockquote,
  formatBold,
  formatBulletList,
  formatCodeBlock,
  formatHeading,
  formatImage,
  formatItalic,
  formatLink,
  formatTable,
  type HeadingLevel,
} from './extensions/markdownFormat';
export {
  type CurrentDocContext,
  type ExtractedLink,
  extractLinksFromState,
  findLinkAtPos,
  isLinkTriggerEvent,
  markdownLinkPlugin,
  type ParsedLinkTarget,
  parseLinkTarget,
  resolveHeadingAnchor,
} from './extensions/markdownLinks';
export {
  arrayBufferToBase64,
  buildMarkdownImageSnippet,
  extractImageExtFromFile,
  extractImageFileFromDataTransfer,
  handleImageInsert,
  type HandleImageInsertOptions,
  type ImageInputFile,
  type ImageInsertOutcome,
  MAX_IMAGE_SIZE_BYTES,
} from './extensions/markdownImages';
export {
  createCodeIndentCommand,
  createCodeOutdentCommand,
  detectDocumentLanguage,
  detectFileIndentation,
  type DetectedLanguage,
  type DetectedLanguageId,
  type FileIndentation,
  getStreamLanguageExtension,
} from './extensions/codeLanguages';
export {
  buildDefaultPdfExportPath,
  buildPlainTextFallback,
  buildPrintHtmlDocument,
  copyMarkdownAsRichText,
  escapeHtml,
  renderMarkdownToRichHtml,
  sanitizeHref,
} from './export/markdownExport';
export {
  DIAGNOSTICS_MAX_BYTES,
  diagnosticsField,
  type DiagnosticsResult,
  dispatchDiagnostics,
  type EditorDiagnostic,
  PLAIN_TEXT_FALLBACK_BYTES,
  runLightweightDiagnostics,
  setDiagnosticsEffect,
} from './extensions/codeDiagnostics';
export {
  createDocTabStub,
  type CreateDocTabStubInput,
  type DocTabKind,
  type DocTabStub,
  type DocTabViewportSnapshot,
} from './core/docSession';
export {
  DEFAULT_EDITOR_STATE_POOL_CAPACITY,
  EditorStatePool,
  MIN_EDITOR_STATE_POOL_CAPACITY,
} from './core/editorPool';
