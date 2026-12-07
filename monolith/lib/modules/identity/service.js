// Identity business logic: registration, login, and the /me projection for each role. Password
// hashing (bcryptjs, synchronous) and JWT issuance live here, at the service layer, not in routes.
// A provider register is one transaction that also creates the provider_profiles
// row, so a provider can never exist without its profile (the wallet lives in payment-svc).
import bcrypt from "bcryptjs";
import { config } from "../../config.js";
import { getDb } from "../../db/index.js";
import { issueUserToken } from "../../http/keycloak.js";
import * as repository from "./repository.js";
import * as providersRepository from "../providers/repository.js";
import { ConflictError, UnauthorizedError, NotFoundError } from "../../errors.js";

function publicCustomer(row) {
  return { id: row.id, email: row.email, name: row.name, phone: row.phone, created_at: row.created_at };
}
function publicProvider(row) {
  return { id: row.id, email: row.email, name: row.name, phone: row.phone, created_at: row.created_at };
}

export function registerCustomer({ email, password, name, phone }) {
  if (repository.findCustomerByEmail(email)) {
    throw new ConflictError(`email ${email} is already registered`);
  }
  const passwordHash = bcrypt.hashSync(password, config.bcryptRounds);
  const id = repository.insertCustomer({ email, passwordHash, name, phone });
  return publicCustomer(repository.findCustomerById(id));
}

// Logs the user in at Keycloak (Area B). The username in Keycloak is "<role>-<id>", because a
// customer and a provider may share an email address and ids repeat across the three tables.
function keycloakToken(role, row, password) {
  return issueUserToken({ username: `${role}-${row.id}`, uid: row.id, role, email: row.email, password });
}

export async function loginCustomer({ email, password }) {
  const customer = repository.findCustomerByEmail(email);
  if (!customer || !bcrypt.compareSync(password, customer.password_hash)) {
    throw new UnauthorizedError("invalid email or password");
  }
  const { token, expiresIn } = await keycloakToken("customer", customer, password);
  return { token, expiresIn, customer: publicCustomer(customer) };
}

export function registerProvider({ email, password, name, phone, company_name }) {
  if (repository.findProviderByEmail(email)) {
    throw new ConflictError(`email ${email} is already registered`);
  }
  const passwordHash = bcrypt.hashSync(password, config.bcryptRounds);
  const create = getDb().transaction(() => {
    const id = repository.insertProvider({ email, passwordHash, name, phone });
    repository.insertProviderProfile(id, company_name);
    return id;
  });
  const id = create();
  return publicProvider(repository.findProviderById(id));
}

export async function loginProvider({ email, password }) {
  const provider = repository.findProviderByEmail(email);
  if (!provider || !bcrypt.compareSync(password, provider.password_hash)) {
    throw new UnauthorizedError("invalid email or password");
  }
  const profile = providersRepository.findProfile(provider.id);
  const { token, expiresIn } = await keycloakToken("provider", provider, password);
  return { token, expiresIn, is_approved: profile ? Boolean(profile.is_approved) : false };
}

export async function loginAdmin({ email, password }) {
  const admin = repository.findAdminByEmail(email);
  if (!admin || !bcrypt.compareSync(password, admin.password_hash)) {
    throw new UnauthorizedError("invalid email or password");
  }
    const { token, expiresIn } = await keycloakToken("admin", admin, password);
  return { token, expiresIn };
}

// The /me projection, role-appropriate.
export function getMe(auth) {
  if (auth.role === "customer") {
    const c = repository.findCustomerById(auth.sub);
    if (!c) throw new NotFoundError("customer not found");
    return { role: "customer", ...publicCustomer(c) };
  }
  if (auth.role === "provider") {
    const p = repository.findProviderById(auth.sub);
    if (!p) throw new NotFoundError("provider not found");
    const profile = providersRepository.findProfile(auth.sub);
    return { role: "provider", ...publicProvider(p), profile: profile ?? null };
  }
  const a = repository.findAdminById(auth.sub);
  if (!a) throw new NotFoundError("admin not found");
  return { role: "admin", id: a.id, email: a.email, name: a.name };
}

