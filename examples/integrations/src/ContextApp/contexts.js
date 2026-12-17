import { createContext } from 'react';

export const CartContext = createContext(null);
export const QuantityContext = createContext(null);
CartContext.displayName = 'CartContext';
QuantityContext.displayName = 'QuantityContext';
