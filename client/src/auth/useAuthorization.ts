import { useContext } from 'react';
import { AuthorizationContext } from './authorizationContext';

export function useAuthorization() {
    const value = useContext(AuthorizationContext);
    if (!value) throw new Error('AuthorizationProvider is missing');
    return value;
}
