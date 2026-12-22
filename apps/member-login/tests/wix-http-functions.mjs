// @ts-nocheck

export const ok = ({ body, headers = {} }) => ({ status: 200, headers, body });
export const badRequest = ({ body, headers = {} }) => ({ status: 400, headers, body });
export const serverError = ({ body, headers = {} }) => ({ status: 500, headers, body });
export const response = ({ body, status = 200, headers = {} } = {}) => ({ status, headers, body });
