import { createContext } from 'react';

// The reducer scenario models a notification that requests a refresh. The inbox
// can request it without also subscribing to the pricing state.
export const RefreshDispatch = createContext(null);
