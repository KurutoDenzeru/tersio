// OMP entry: the session extension compresses payload events without overriding provider transports.
// It imports no OMP provider packages, so the entry loads without them.
import headroomSessionExtension from './index.ts';

// OMP's native OpenRouter adapter retains its own Responses/Completions selection.
export default headroomSessionExtension;
