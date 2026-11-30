export class UpdateError extends Error {
  readonly exitCode = 1;

  constructor(message: string) {
    super(message);
    this.name = "UpdateError";
  }
}
