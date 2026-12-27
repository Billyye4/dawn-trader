// Random sequences with the pretend broker. See helpers/stop-random.ts.

import { describe } from "vitest";
import { stopsWhateverHappens } from "./helpers/stop-random";

describe("stops and sales, whatever happens", () => stopsWhateverHappens());
