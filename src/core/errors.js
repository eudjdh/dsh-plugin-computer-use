/** Errors shared by the computer tool and its backend client. */

/**
 * A tool-level failure that is safe to show to the model.
 * The message is the only text the model sees; code is for tests and logs.
 */
export class ComputerError extends Error {
  /**
   * @param {string} code stable uppercase code, e.g. INVALID_ARGS
   * @param {string} message human-readable, model-facing text
   * @param {unknown} [data] optional structured detail for logs/tests
   */
  constructor(code, message, data = undefined) {
    super(message)
    this.name = 'ComputerError'
    this.code = code
    this.data = data
  }
}

/**
 * A backend process/protocol failure.
 */
export class BackendError extends Error {
  /**
   * @param {string} code backend error code or transport code
   * @param {string} message human-readable message
   * @param {unknown} [data] optional backend detail
   */
  constructor(code, message, data = undefined) {
    super(message)
    this.name = 'BackendError'
    this.code = code
    this.data = data
  }
}

/**
 * Render one failure as the tool's text result.
 * @param {unknown} error
 * @returns {string}
 */
export function errorText(error) {
  if (error instanceof ComputerError || error instanceof BackendError) {
    return `Error: [${error.code}] ${error.message}`
  }
  return `Error: ${error instanceof Error ? error.message : String(error)}`
}
