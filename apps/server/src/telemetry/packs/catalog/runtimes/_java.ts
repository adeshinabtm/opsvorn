// Exception class and message from a Java / .NET style stack trace in `source` (not a pack).

export const exceptionDetails = (source = 'msg'): Record<string, unknown> => ({
  type: 'grok',
  name: 'Exception',
  source,
  partial: true,
  rules: ['(?<error__kind>(?:[A-Za-z_$][\\w$]*\\.)+[A-Z][\\w$]*(?:Exception|Error))(?::[ ]?(?<error__message>[^\\n]*))?\\r?\\n\\s+at '],
});
