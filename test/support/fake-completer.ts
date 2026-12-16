// A stand-in Completer for the tests of the titler and the summarizer: records what it was asked
// (the system prompt, the input and the model hint) and answers with canned text or an error.
import { Completer, Completion } from "@lightstart/harness/agent/completer.ts";

/** One call the fake answered. */
export class FakeCall {
  system = "";
  input = "";
  model = "";
}

export class FakeCompleter extends Completer {
  /** The text an answer carries; cleaned by the caller. */
  answer = "";
  /** Set to make the call fail: the completion carries this error and no text. */
  error = "";
  calls: FakeCall[] = [];

  complete(system: string, input: string, model: string): Promise<Completion> {
    const call = new FakeCall();
    call.system = system;
    call.input = input;
    call.model = model;
    this.calls.push(call);
    const completion = new Completion();
    completion.text = this.answer;
    completion.error = this.error;
    return Promise.resolve(completion);
  }
}
