// OMP entry: the session extension compresses payload events without overriding provider transports.
// This also keeps its imports usable by the CLI, where OMP's provider packages do not exist.
import headroomSessionExtension from './index.ts';

// OMP's native OpenRouter adapter retains its own Responses/Completions selection.
export default headroomSessionExtension;
