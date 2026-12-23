/**
 * Integration Test Suite for COG Generated Backend
 *
 * This test suite starts the example server in-process, runs comprehensive
 * API tests covering CRUD operations, relationships, filtering, and field
 * exposure/acceptance controls, then cleans up all test data.
 *
 * Prerequisites:
 * - Database must be initialized: deno task db:init
 * - DATABASE_URL must be set in .env or via environment variable
 *
 * Usage: deno task test:integration
 */

import { assert, assertEquals, assertExists, assertMatch, assertRejects, assertThrows } from '@std/assert';
import { and, eq, lt, type SQL } from 'drizzle-orm';
import {
  type AcceptanceTestEntity,
  AcceptanceTestEntityDomain,
  AdvancedDemoDomain,
  advanceddemoDomain,
  type Assignment,
  ConditionFailedException,
  DataTypeDemoDomain,
  datatypedemoDomain,
  type DbTransaction,
  type Department,
  DomainException,
  type Employee,
  encodeFilter,
  type ExposureTestEntity,
  exposuretestentityDomain,
  exposuretestentityTable,
  getSQL,
  type IDCard,
  InvalidFilterException,
  InvalidIdException,
  type KeyedNote,
  KeyedNoteDomain,
  keyednoteDomain,
  keyednoteTable,
  type NewAdvancedDemo,
  NotFoundException,
  type Project,
  type Skill,
  SkillDomain,
  skillDomain,
  SoftDeleteParentDomain,
  softdeleteparentDomain,
  softdeleteparentTable,
  softdeletetagDomain,
  SoftDeleteTestEntityDomain,
  sqlStateOf,
  withNestedTransaction,
  withoutTransaction,
  withTransaction,
  type WriteHookMeta,
} from '../generated/index.ts';
import { canonicalId } from '../generated/domain/id.utils.ts';
import { hiddenIds, hookCalls, junctionProbe } from '../src/hook-probe.ts';
import { type ServerHandle, startServer } from '../src/main.ts';

// ============================================================================
// HTTP Client & Test Utilities
// ============================================================================

const BASE_URL = Deno.env.get('TEST_BASE_URL') || 'http://localhost:3000';
const SERVER_STARTUP_TIMEOUT_MS = 30000;
const HEALTH_CHECK_INTERVAL_MS = 500;

async function GET<T>(path: string): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const response = await fetch(url, {
    method: 'GET',
    headers: { 'Content-Type': 'application/json' },
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`GET ${path} failed: ${response.status} ${error}`);
  }

  const json = await response.json();
  if (json.pagination !== undefined) {
    return json;
  }
  return json.data || json;
}

async function POST<T>(path: string, body: unknown): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`POST ${path} failed: ${response.status} ${error}`);
  }

  const json = await response.json();
  return json.data;
}

async function PUT<T>(path: string, body: unknown): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const response = await fetch(url, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`PUT ${path} failed: ${response.status} ${error}`);
  }

  const json = await response.json();
  return json.data;
}

async function DELETE<T>(path: string): Promise<T> {
  const url = `${BASE_URL}${path}`;
  const response = await fetch(url, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
  });

  if (!response.ok) {
    const error = await response.text();
    throw new Error(`DELETE ${path} failed: ${response.status} ${error}`);
  }

  const json = await response.json();
  return json.data;
}

async function REQUEST(
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; ok: boolean; data?: unknown; error?: string }> {
  const url = `${BASE_URL}${path}`;
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });

  if (response.ok) {
    const json = await response.json();
    return { status: response.status, ok: true, data: json.data };
  } else {
    const errorText = await response.text();
    let error = errorText;
    try {
      const errorJson = JSON.parse(errorText);
      error = errorJson.error || errorText;
    } catch {
      // Keep errorText as-is if not JSON
    }
    return { status: response.status, ok: false, error };
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertIsUUID(value: string, fieldName: string): void {
  assertMatch(value, UUID_REGEX, `${fieldName} should be a valid UUID`);
}

function assertArray(value: unknown, fieldName: string): asserts value is unknown[] {
  assert(Array.isArray(value), `${fieldName} should be an array, got: ${typeof value}`);
}

function logSection(title: string): void {
  console.log(`\n${'='.repeat(60)}`);
  console.log(`  ${title}`);
  console.log('='.repeat(60));
}

function logStep(step: string): void {
  console.log(`\n> ${step}`);
}

function logSuccess(message: string): void {
  console.log(`  ${message}`);
}

function logData(label: string, data: unknown): void {
  console.log(`  ${label}:`, JSON.stringify(data, null, 2).split('\n').slice(0, 10).join('\n  '));
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for work that is not awaited by its caller (after* hooks) to reach a state
 */
const waitUntil = async (condition: () => boolean, description: string, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for: ${description}`);
    }
    await sleep(20);
  }
};

// ============================================================================
// Test Types
// ============================================================================

type EmployeeWithRelations = Employee & {
  department?: Department;
  skillList?: Skill[];
  assignmentList?: Assignment[];
  idCard?: IDCard;
};

type DepartmentWithRelations = Department & {
  employeeList?: Employee[];
};

// Store created entity IDs for cleanup and relationships
const createdIds = {
  departments: [] as string[],
  employees: [] as string[],
  projects: [] as string[],
  skills: [] as string[],
  assignments: [] as string[],
  idCards: [] as string[],
  exposureTestEntities: [] as string[],
  acceptanceTestEntities: [] as string[],
  softDeleteTestEntities: [] as string[],
  softDeleteParents: [] as string[],
  softDeleteChildren: [] as string[],
  softDeleteTags: [] as string[],
};

// ============================================================================
// Test Suite
// ============================================================================

async function runTests(): Promise<void> {
  console.log('\nStarting API Demo & Test Suite...\n');

  // ========================================
  // 1. CREATE DEPARTMENTS
  // ========================================
  logSection('1. Creating Departments with Spatial Data');

  logStep('Creating Engineering department in San Francisco');
  const engineering = await POST('/api/department', {
    name: 'Engineering',
    location: {
      type: 'Point',
      coordinates: [-122.4194, 37.7749], // San Francisco
    },
  }) as Department;

  assertExists(engineering.id, 'engineering.id');
  assertIsUUID(engineering.id, 'engineering.id');
  assertEquals(engineering.name, 'Engineering', 'Department name should match');
  assertExists(engineering.location, 'engineering.location');
  logSuccess(`Created department: ${engineering.name} (ID: ${engineering.id})`);
  createdIds.departments.push(engineering.id);

  logStep('Creating Marketing department in Los Angeles');
  const marketing = await POST('/api/department', {
    name: 'Marketing',
    location: {
      type: 'Point',
      coordinates: [-118.2437, 34.0522], // Los Angeles
    },
  }) as Department;

  assertExists(marketing.id, 'marketing.id');
  assertEquals(marketing.name, 'Marketing', 'Department name should match');
  logSuccess(`Created department: ${marketing.name} (ID: ${marketing.id})`);
  createdIds.departments.push(marketing.id);

  // ========================================
  // 2. CREATE EMPLOYEES
  // ========================================
  logSection('2. Creating Employees with Foreign Keys');

  logStep('Creating John Doe in Engineering department');
  const john = await POST('/api/employee', {
    firstName: 'John',
    lastName: 'Doe',
    email: 'john.doe@example.com',
    departmentId: engineering.id,
  }) as Employee;

  assertExists(john.id, 'john.id');
  assertIsUUID(john.id, 'john.id');
  assertEquals(john.firstName, 'John', 'First name should match');
  assertEquals(john.email, 'john.doe@example.com', 'Email should match');
  assertEquals(john.departmentId, engineering.id, 'Department FK should match');
  logSuccess(`Created employee: ${john.firstName} ${john.lastName} (ID: ${john.id})`);
  createdIds.employees.push(john.id);

  logStep('Creating Jane Smith in Engineering department');
  const jane = await POST('/api/employee', {
    firstName: 'Jane',
    lastName: 'Smith',
    email: 'jane.smith@example.com',
    departmentId: engineering.id,
  }) as Employee;

  assertExists(jane.id, 'jane.id');
  assertEquals(jane.departmentId, engineering.id, 'Department FK should match');
  logSuccess(`Created employee: ${jane.firstName} ${jane.lastName} (ID: ${jane.id})`);
  createdIds.employees.push(jane.id);

  logStep('Creating Bob Wilson in Marketing department');
  const bob = await POST('/api/employee', {
    firstName: 'Bob',
    lastName: 'Wilson',
    email: 'bob.wilson@example.com',
    departmentId: marketing.id,
  }) as Employee;

  assertExists(bob.id, 'bob.id');
  assertEquals(bob.departmentId, marketing.id, 'Department FK should match');
  logSuccess(`Created employee: ${bob.firstName} ${bob.lastName} (ID: ${bob.id})`);
  createdIds.employees.push(bob.id);

  // ========================================
  // 3. CREATE SKILLS
  // ========================================
  logSection('3. Creating Skills');

  const skillNames = ['TypeScript', 'PostgreSQL', 'Deno', 'React', 'Docker'];
  const skills = [];

  for (const skillName of skillNames) {
    logStep(`Creating skill: ${skillName}`);
    const skill = await POST('/api/skill', { name: skillName }) as Skill;

    assertExists(skill.id, `skill.id for ${skillName}`);
    assertEquals(skill.name, skillName, 'Skill name should match');
    logSuccess(`Created skill: ${skill.name} (ID: ${skill.id})`);

    skills.push(skill);
    createdIds.skills.push(skill.id);
  }

  // ========================================
  // 4. ADD SKILLS TO EMPLOYEES (Many-to-Many)
  // ========================================
  logSection('4. Adding Skills to Employees (Many-to-Many)');

  logStep('Adding TypeScript and PostgreSQL skills to John');
  await POST(`/api/employee/${john.id}/skillList`, {
    ids: [skills[0].id, skills[1].id], // TypeScript, PostgreSQL
  });
  logSuccess('Skills added successfully');

  logStep('Verifying John has 2 skills');
  const johnSkills = await GET<unknown[]>(`/api/employee/${john.id}/skillList`);
  assertArray(johnSkills, 'johnSkills');
  assertEquals(johnSkills.length, 2, 'John should have 2 skills');
  logSuccess('Verified skill count');

  logStep('Adding React and Docker skills to Jane');
  await POST(`/api/employee/${jane.id}/skillList`, {
    ids: [skills[3].id, skills[4].id], // React, Docker
  });
  logSuccess('Skills added successfully');

  // ========================================
  // 5. CREATE ID CARDS (One-to-One)
  // ========================================
  logSection('5. Creating ID Cards (One-to-One Relationship)');

  logStep('Creating ID card for John');
  const johnCard = await POST('/api/idcard', {
    employeeId: john.id,
    cardNumber: 'EMP-001',
    issueDate: new Date('2024-01-01').getTime(),
    expiryDate: new Date('2029-01-01').getTime(),
  }) as IDCard;

  assertExists(johnCard.id, 'johnCard.id');
  assertEquals(johnCard.employeeId, john.id, 'Employee FK should match');
  assertEquals(johnCard.cardNumber, 'EMP-001', 'Card number should match');
  logSuccess(`Created ID card: ${johnCard.cardNumber} for ${john.firstName}`);
  createdIds.idCards.push(johnCard.id);

  // ========================================
  // 6. CREATE MENTOR RELATIONSHIPS (Self-Referential Many-to-Many)
  // ========================================
  logSection('6. Creating Mentor Relationships (Self-Referential)');

  logStep('Making John a mentor of Jane');
  await POST(`/api/employee/${john.id}/menteeList`, {
    ids: [jane.id],
  });
  logSuccess('Mentor relationship created');

  logStep('Verifying John has 1 mentee');
  const johnMentees = await GET<unknown[]>(`/api/employee/${john.id}/menteeList`);
  assertArray(johnMentees, 'johnMentees');
  assertEquals(johnMentees.length, 1, 'John should have 1 mentee');
  logSuccess('Verified mentee relationship');

  // ========================================
  // 7. CREATE PROJECTS
  // ========================================
  logSection('7. Creating Projects with Spatial Boundaries');

  logStep('Creating Mobile App project');
  const mobileApp = await POST('/api/project', {
    name: 'Mobile App Redesign',
    boundary: {
      type: 'Polygon',
      coordinates: [[
        [-122.5, 37.7],
        [-122.3, 37.7],
        [-122.3, 37.8],
        [-122.5, 37.8],
        [-122.5, 37.7],
      ]],
    },
  }) as Project;

  assertExists(mobileApp.id, 'mobileApp.id');
  assertEquals(mobileApp.name, 'Mobile App Redesign', 'Project name should match');
  logSuccess(`Created project: ${mobileApp.name} (ID: ${mobileApp.id})`);
  createdIds.projects.push(mobileApp.id);

  logStep('Creating Backend API project');
  const backendAPI = await POST('/api/project', {
    name: 'Backend API Development',
    boundary: {
      type: 'Polygon',
      coordinates: [[
        [-118.3, 34.0],
        [-118.1, 34.0],
        [-118.1, 34.1],
        [-118.3, 34.1],
        [-118.3, 34.0],
      ]],
    },
  }) as Project;

  assertExists(backendAPI.id, 'backendAPI.id');
  logSuccess(`Created project: ${backendAPI.name} (ID: ${backendAPI.id})`);
  createdIds.projects.push(backendAPI.id);

  // ========================================
  // 8. CREATE ASSIGNMENTS (Employee-Project Junction)
  // ========================================
  logSection('8. Creating Assignments (Employee-Project Relationships)');

  logStep('Assigning John to Mobile App project as Lead Developer');
  const assignment1 = await POST('/api/assignment', {
    employeeId: john.id,
    projectId: mobileApp.id,
    role: 'Lead Developer',
    hours: 40,
  }) as Assignment;

  assertExists(assignment1.id, 'assignment1.id');
  assertEquals(assignment1.employeeId, john.id, 'Employee FK should match');
  assertEquals(assignment1.projectId, mobileApp.id, 'Project FK should match');
  assertEquals(assignment1.role, 'Lead Developer', 'Role should match');
  logSuccess('Assignment created');
  createdIds.assignments.push(assignment1.id);

  logStep('Assigning Jane to Backend API project as Developer');
  const assignment2 = await POST('/api/assignment', {
    employeeId: jane.id,
    projectId: backendAPI.id,
    role: 'Developer',
    hours: 35,
  }) as Assignment;

  assertExists(assignment2.id, 'assignment2.id');
  logSuccess('Assignment created');
  createdIds.assignments.push(assignment2.id);

  logStep('Assigning Bob to Mobile App project as Designer');
  const assignment3 = await POST('/api/assignment', {
    employeeId: bob.id,
    projectId: mobileApp.id,
    role: 'UI/UX Designer',
    hours: 30,
  }) as Assignment;

  assertExists(assignment3.id, 'assignment3.id');
  logSuccess('Assignment created');
  createdIds.assignments.push(assignment3.id);

  // ========================================
  // 9. QUERY WITH INCLUDES
  // ========================================
  logSection('9. Querying with Relationship Includes');

  logStep('Getting John with department and skills included');
  const johnFull = await GET(`/api/employee/${john.id}?include=department,skillList`) as EmployeeWithRelations;

  assertExists(johnFull.department, 'johnFull.department');
  assertEquals(johnFull.department!.name, 'Engineering', 'Department name should match');
  assertArray(johnFull.skillList, 'johnFull.skillList');
  assertEquals(johnFull.skillList!.length, 2, 'Should have 2 skills included');
  logSuccess('Successfully loaded employee with relationships');
  logData('John with relationships', johnFull);

  logStep('Getting department with employee list');
  const engWithEmployees = await GET(
    `/api/department/${engineering.id}?include=employeeList`,
  ) as DepartmentWithRelations;

  assertArray(engWithEmployees.employeeList, 'engWithEmployees.employeeList');
  assertEquals(engWithEmployees.employeeList!.length, 2, 'Engineering should have 2 employees');
  logSuccess('Successfully loaded department with employees');

  // ========================================
  // 10. UPDATE OPERATIONS
  // ========================================
  logSection('10. Testing Update Operations');

  logStep("Updating John's first name to Johnny");
  const updatedJohn = await PUT(`/api/employee/${john.id}`, {
    firstName: 'Johnny',
  }) as Employee;

  assertEquals(updatedJohn.id, john.id, 'ID should not change');
  assertEquals(updatedJohn.firstName, 'Johnny', 'First name should be updated');
  assertEquals(updatedJohn.lastName, john.lastName, 'Last name should remain unchanged');
  logSuccess('Employee updated successfully');

  logStep('Updating assignment hours');
  const updatedAssignment = await PUT(`/api/assignment/${assignment1.id}`, {
    hours: 45,
  }) as Assignment;

  assertEquals(updatedAssignment.hours, 45, 'Hours should be updated');
  logSuccess('Assignment updated successfully');

  // ========================================
  // 10.5. ERROR HANDLING - 404 NOT FOUND
  // ========================================
  logSection('10.5. Testing 404 Error Handling');

  // Test UPDATE with non-existent ID
  logStep('Attempting to update non-existent employee (should return 404)');
  const fakeEmployeeId = crypto.randomUUID();
  const updateResponse = await REQUEST('PUT', `/api/employee/${fakeEmployeeId}`, {
    firstName: 'Should',
    lastName: 'Fail',
  });

  assertEquals(updateResponse.status, 404, 'Should return HTTP 404');
  assertEquals(updateResponse.ok, false, 'Response should not be ok');
  assertExists(updateResponse.error, 'Error message should exist');
  assert(
    updateResponse.error!.includes(fakeEmployeeId),
    'Error message should include the entity ID',
  );
  logSuccess(`✓ UPDATE returned 404 for non-existent employee: ${updateResponse.error}`);

  // Test DELETE with non-existent ID
  logStep('Attempting to delete non-existent employee (should return 404)');
  const deleteResponse = await REQUEST('DELETE', `/api/employee/${fakeEmployeeId}`);

  assertEquals(deleteResponse.status, 404, 'Should return HTTP 404');
  assertEquals(deleteResponse.ok, false, 'Response should not be ok');
  assertExists(deleteResponse.error, 'Error message should exist');
  assert(
    deleteResponse.error!.includes(fakeEmployeeId),
    'Error message should include the entity ID',
  );
  logSuccess(`✓ DELETE returned 404 for non-existent employee: ${deleteResponse.error}`);

  // Test GET with non-existent ID (should also return 404)
  logStep('Attempting to get non-existent employee (should return 404)');
  const getResponse = await REQUEST('GET', `/api/employee/${fakeEmployeeId}`);

  assertEquals(getResponse.status, 404, 'Should return HTTP 404');
  assertEquals(getResponse.ok, false, 'Response should not be ok');
  assertExists(getResponse.error, 'Error message should exist');
  logSuccess(`✓ GET returned 404 for non-existent employee: ${getResponse.error}`);

  logSuccess('All 404 error handling tests passed!');

  // ========================================
  // 11. PAGINATION AND ORDERING
  // ========================================
  logSection('11. Testing Pagination and Ordering');

  logStep('Getting employees with pagination (limit=2, offset=0)');
  const page1 = await GET<{ data: unknown[]; pagination: { total: number } }>('/api/employee?limit=2&offset=0');

  assertArray(page1.data, 'page1.data');
  assertEquals(page1.data.length, 2, 'Should return 2 employees');
  assert(page1.pagination.total >= 3, `Total (${page1.pagination.total}) should be >= 3`);
  logSuccess(`Got page 1: ${page1.data.length} employees out of ${page1.pagination.total} total`);

  logStep('Getting employees ordered by lastName ascending');
  const ordered = await GET<{ data: Array<{ lastName: string }> }>(
    '/api/employee?orderBy=lastName&orderDirection=asc',
  );

  assertArray(ordered.data, 'ordered.data');
  assert(ordered.data.length > 0, `Should have employees, got ${ordered.data.length}`);
  logSuccess('Employees ordered successfully');

  // ========================================
  // 12. LIST OPERATIONS
  // ========================================
  logSection('12. Testing List Operations');

  logStep('Listing all departments');
  const allDepts = await GET<{ data: unknown[] }>('/api/department');

  assertArray(allDepts.data, 'allDepts.data');
  assert(allDepts.data.length >= 2, `Should have at least 2 departments, got ${allDepts.data.length}`);
  logSuccess(`Found ${allDepts.data.length} departments`);

  logStep('Listing all projects');
  const allProjects = await GET<{ data: unknown[] }>('/api/project');

  assertArray(allProjects.data, 'allProjects.data');
  assert(allProjects.data.length >= 2, `Should have at least 2 projects, got ${allProjects.data.length}`);
  logSuccess(`Found ${allProjects.data.length} projects`);

  // ========================================
  // 13. MANY-TO-MANY RELATIONSHIP QUERIES
  // ========================================
  logSection('13. Querying Many-to-Many Relationship Endpoints');

  logStep("Getting John's skills via many-to-many endpoint");
  const johnSkillsViaEndpoint = await GET<unknown[]>(`/api/employee/${john.id}/skillList`);

  assertArray(johnSkillsViaEndpoint, 'johnSkillsViaEndpoint');
  assertEquals(johnSkillsViaEndpoint.length, 2, 'John should have 2 skills');
  logSuccess(`Found ${johnSkillsViaEndpoint.length} skills for John via many-to-many endpoint`);

  logStep("Getting John's mentees via self-referential many-to-many endpoint");
  const johnMenteesViaEndpoint = await GET<unknown[]>(`/api/employee/${john.id}/menteeList`);

  assertArray(johnMenteesViaEndpoint, 'johnMenteesViaEndpoint');
  assertEquals(johnMenteesViaEndpoint.length, 1, 'John should have 1 mentee');
  logSuccess(`Found ${johnMenteesViaEndpoint.length} mentees for John via many-to-many endpoint`);

  // ========================================
  // 12. ENDPOINT CONFIGURATION TESTS
  // ========================================
  logSection('12. Testing Endpoint Configuration (RestrictedEntity)');

  logStep('Testing that all RestrictedEntity endpoints are disabled');

  // Test readMany endpoint (GET /api/restrictedentity)
  logStep('Attempting to list RestrictedEntity (should return 404)');
  const listResponse = await REQUEST('GET', '/api/restrictedentity');
  assertEquals(listResponse.status, 404, 'GET /api/restrictedentity should return HTTP 404');
  assertEquals(listResponse.ok, false, 'Response should not be ok');
  logSuccess('✓ List endpoint correctly returns 404 (disabled)');

  // Test create endpoint (POST /api/restrictedentity)
  logStep('Attempting to create RestrictedEntity (should return 404)');
  const createResponse = await REQUEST('POST', '/api/restrictedentity', {
    name: 'Test Entity',
  });
  assertEquals(createResponse.status, 404, 'POST /api/restrictedentity should return HTTP 404');
  assertEquals(createResponse.ok, false, 'Response should not be ok');
  logSuccess('✓ Create endpoint correctly returns 404 (disabled)');

  // Test readOne endpoint (GET /api/restrictedentity/:id)
  logStep('Attempting to get RestrictedEntity by ID (should return 404)');
  const testId = crypto.randomUUID();
  const getOneResponse = await REQUEST('GET', `/api/restrictedentity/${testId}`);
  assertEquals(getOneResponse.status, 404, 'GET /api/restrictedentity/:id should return HTTP 404');
  assertEquals(getOneResponse.ok, false, 'Response should not be ok');
  logSuccess('✓ Get-by-ID endpoint correctly returns 404 (disabled)');

  // Test update endpoint (PUT /api/restrictedentity/:id)
  logStep('Attempting to update RestrictedEntity (should return 404)');
  const updateRestrictedResponse = await REQUEST('PUT', `/api/restrictedentity/${testId}`, {
    name: 'Updated Name',
  });
  assertEquals(updateRestrictedResponse.status, 404, 'PUT /api/restrictedentity/:id should return HTTP 404');
  assertEquals(updateRestrictedResponse.ok, false, 'Response should not be ok');
  logSuccess('✓ Update endpoint correctly returns 404 (disabled)');

  // Test delete endpoint (DELETE /api/restrictedentity/:id)
  logStep('Attempting to delete RestrictedEntity (should return 404)');
  const deleteRestrictedResponse = await REQUEST('DELETE', `/api/restrictedentity/${testId}`);
  assertEquals(deleteRestrictedResponse.status, 404, 'DELETE /api/restrictedentity/:id should return HTTP 404');
  assertEquals(deleteRestrictedResponse.ok, false, 'Response should not be ok');
  logSuccess('✓ Delete endpoint correctly returns 404 (disabled)');

  logSuccess('All endpoint configuration tests passed!');

  // ========================================
  // 13. FILTERING
  // ========================================
  logSection('13. Testing Filtering (where parameter)');

  // 13.1 Simple Equality Filter
  logStep('13.1 Filter employees by firstName (eq)');
  const filteredByFirstName = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${encodeFilter({ field: 'firstName', op: 'eq', value: 'Jane' })}`,
  );
  assertArray(filteredByFirstName.data, 'filteredByFirstName.data');
  assertEquals(filteredByFirstName.data.length, 1, 'Should find exactly 1 employee named Jane');
  assertEquals((filteredByFirstName.data[0] as Employee).firstName, 'Jane', 'Should be Jane');
  logSuccess('✓ Simple equality filter works');

  // 13.2 Numeric Comparison (gte)
  logStep('13.2 Filter employees created after a timestamp (gte)');
  const timestampBefore = Date.now() - 60000; // 1 minute ago
  const filteredByDate = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${encodeFilter({ field: 'createdAt', op: 'gte', value: timestampBefore })}`,
  );
  assertArray(filteredByDate.data, 'filteredByDate.data');
  assert(filteredByDate.data.length >= 1, `Should find employees created recently, got ${filteredByDate.data.length}`);
  logSuccess('✓ Numeric comparison filter (gte) works');

  // 13.3 Pattern Matching (ilike) - case insensitive
  logStep('13.3 Filter employees by email pattern (ilike)');
  const filteredByEmail = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${encodeFilter({ field: 'email', op: 'ilike', value: '%@example.com' })}`,
  );
  assertArray(filteredByEmail.data, 'filteredByEmail.data');
  assert(
    filteredByEmail.data.length >= 3,
    `Should find all employees with @example.com emails, got ${filteredByEmail.data.length}`,
  );
  logSuccess('✓ Pattern matching filter (ilike) works');

  // 13.4 IN Operator
  logStep('13.4 Filter employees by firstName IN list');
  const filteredByIn = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${encodeFilter({ field: 'firstName', op: 'in', value: ['Jane', 'Bob'] })}`,
  );
  assertArray(filteredByIn.data, 'filteredByIn.data');
  assertEquals(filteredByIn.data.length, 2, 'Should find Jane and Bob');
  const names = filteredByIn.data.map((e) => (e as Employee).firstName).sort();
  assert(names.includes('Jane') && names.includes('Bob'), 'Should include Jane and Bob');
  logSuccess('✓ IN operator filter works');

  // 13.5 Nested AND Filter
  logStep('13.5 Filter with AND (department AND firstName)');
  const filteredByAnd = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${
      encodeFilter({
        and: [
          { field: 'departmentId', op: 'eq', value: engineering.id },
          { field: 'firstName', op: 'eq', value: 'Jane' },
        ],
      })
    }`,
  );
  assertArray(filteredByAnd.data, 'filteredByAnd.data');
  assertEquals(filteredByAnd.data.length, 1, 'Should find only Jane in Engineering');
  assertEquals((filteredByAnd.data[0] as Employee).firstName, 'Jane', 'Should be Jane');
  assertEquals((filteredByAnd.data[0] as Employee).departmentId, engineering.id, 'Should be in Engineering');
  logSuccess('✓ Nested AND filter works');

  // 13.6 Nested OR Filter
  logStep('13.6 Filter with OR (firstName OR firstName)');
  const filteredByOr = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${
      encodeFilter({
        or: [
          { field: 'firstName', op: 'eq', value: 'Jane' },
          { field: 'firstName', op: 'eq', value: 'Bob' },
        ],
      })
    }`,
  );
  assertArray(filteredByOr.data, 'filteredByOr.data');
  assertEquals(filteredByOr.data.length, 2, 'Should find Jane and Bob via OR');
  logSuccess('✓ Nested OR filter works');

  // 13.7 Complex Nested AND/OR
  logStep('13.7 Filter with complex AND/OR nesting');
  const filteredComplex = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${
      encodeFilter({
        and: [
          { field: 'departmentId', op: 'eq', value: engineering.id },
          {
            or: [
              { field: 'firstName', op: 'eq', value: 'Johnny' }, // Updated John -> Johnny earlier
              { field: 'firstName', op: 'eq', value: 'Jane' },
            ],
          },
        ],
      })
    }`,
  );
  assertArray(filteredComplex.data, 'filteredComplex.data');
  assertEquals(filteredComplex.data.length, 2, 'Should find Johnny and Jane in Engineering');
  logSuccess('✓ Complex nested AND/OR filter works');

  // 13.8 isNull Operator - Test on createdAt (never null for existing records)
  logStep('13.8 Test isNull operator');

  // Filter employees where createdAt is NOT null (all employees should match)
  const employeesCreatedAtNotNull = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${encodeFilter({ field: 'createdAt', op: 'isNull', value: false })}`,
  );
  assertArray(employeesCreatedAtNotNull.data, 'employeesCreatedAtNotNull.data');
  assert(
    employeesCreatedAtNotNull.data.length >= 3,
    `Should find all employees (createdAt is never null), got ${employeesCreatedAtNotNull.data.length}`,
  );
  logSuccess('✓ isNull: false filter works');

  // Filter employees where createdAt IS null (none should match)
  const employeesCreatedAtNull = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${encodeFilter({ field: 'createdAt', op: 'isNull', value: true })}`,
  );
  assertArray(employeesCreatedAtNull.data, 'employeesCreatedAtNull.data');
  assertEquals(employeesCreatedAtNull.data.length, 0, 'Should find no employees with null createdAt');
  assertEquals(employeesCreatedAtNull.pagination.total, 0, 'Total should be 0');
  logSuccess('✓ isNull: true filter works');

  // 13.9 Filter with Pagination
  logStep('13.9 Filter with pagination');
  const filteredWithPagination = await GET<
    { data: Employee[]; pagination: { total: number; limit: number; offset: number } }
  >(
    `/api/employee?where=${encodeFilter({ field: 'departmentId', op: 'eq', value: engineering.id })}&limit=1&offset=0`,
  );
  assertArray(filteredWithPagination.data, 'filteredWithPagination.data');
  assertEquals(filteredWithPagination.data.length, 1, 'Should return 1 employee (limit=1)');
  assertEquals(filteredWithPagination.pagination.total, 2, 'Total should be 2 (Johnny and Jane in Engineering)');
  assertEquals(filteredWithPagination.pagination.limit, 1, 'Limit should be 1');
  logSuccess('✓ Filter with pagination works');

  // 13.10 Filter with Include
  logStep('13.10 Filter with include');
  const filteredWithInclude = await GET<{ data: EmployeeWithRelations[]; pagination: { total: number } }>(
    `/api/employee?where=${encodeFilter({ field: 'firstName', op: 'eq', value: 'Jane' })}&include=department,skillList`,
  );
  assertArray(filteredWithInclude.data, 'filteredWithInclude.data');
  assertEquals(filteredWithInclude.data.length, 1, 'Should find Jane');
  assertExists((filteredWithInclude.data[0] as EmployeeWithRelations).department, 'Department should be included');
  assertArray((filteredWithInclude.data[0] as EmployeeWithRelations).skillList, 'skillList should be included');
  logSuccess('✓ Filter with include works');

  // 13.11 Error Cases
  logStep('13.11 Error cases - Invalid field name');
  const invalidFieldResult = await REQUEST(
    'GET',
    `/api/employee?where=${encodeFilter({ field: 'nonexistent', op: 'eq', value: 'x' })}`,
  );
  assertEquals(invalidFieldResult.status, 400, 'Invalid field should return 400');
  assert(
    (invalidFieldResult.error?.toLowerCase().includes('unknown') ||
      invalidFieldResult.error?.toLowerCase().includes('field')) ?? false,
    'Error should mention unknown field',
  );
  logSuccess('✓ Invalid field returns 400');

  logStep('13.11 Error cases - Malformed base64');
  const malformedBase64Result = await REQUEST('GET', '/api/employee?where=not-valid-base64!!!');
  assertEquals(malformedBase64Result.status, 400, 'Malformed base64 should return 400');
  logSuccess('✓ Malformed base64 returns 400');

  logStep('13.11 Error cases - Invalid JSON');
  const invalidJsonResult = await REQUEST('GET', `/api/employee?where=${btoa('not json')}`);
  assertEquals(invalidJsonResult.status, 400, 'Invalid JSON should return 400');
  logSuccess('✓ Invalid JSON returns 400');

  // 13.12 Empty Filter (no results)
  logStep('13.12 Filter with no matching results');
  const emptyResult = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${encodeFilter({ field: 'firstName', op: 'eq', value: 'NonexistentName12345' })}`,
  );
  assertArray(emptyResult.data, 'emptyResult.data');
  assertEquals(emptyResult.data.length, 0, 'Should return empty array');
  assertEquals(emptyResult.pagination.total, 0, 'Total should be 0');
  logSuccess('✓ Empty filter result works');

  logSuccess('All filtering tests passed!');

  // ========================================
  // 14. FIELD EXPOSURE CONTROL (hidden vs create-only fields)
  // ========================================
  logSection('14. Testing Field Exposure Control (hidden vs create-only fields)');

  // 14.1 POST - verify hiddenField stripped, createOnlyField visible
  logStep('14.1 Create ExposureTestEntity - verify field visibility');
  const exposureEntity = await POST('/api/exposuretestentity', {
    normalField: 'Normal Value',
    hiddenField: 'This should be hidden',
    createOnlyField: 'This should be visible on create only',
  }) as ExposureTestEntity;

  assertExists(exposureEntity.id, 'exposureEntity.id should exist');
  assertEquals(exposureEntity.normalField, 'Normal Value', 'normalField should be present');
  assert(!Object.hasOwn(exposureEntity, 'hiddenField'), 'hiddenField should be stripped from POST response');
  assert(Object.hasOwn(exposureEntity, 'createOnlyField'), 'createOnlyField should be visible in POST response');
  assertEquals(
    (exposureEntity as Record<string, unknown>).createOnlyField,
    'This should be visible on create only',
    'createOnlyField value should match',
  );
  createdIds.exposureTestEntities.push(exposureEntity.id);
  logSuccess('✓ POST: hiddenField stripped, createOnlyField visible');

  // 14.2 GET - verify both hidden and create-only fields stripped
  logStep('14.2 Get ExposureTestEntity by ID - verify both fields stripped');
  const fetchedExposure = await GET<ExposureTestEntity>(`/api/exposuretestentity/${exposureEntity.id}`);
  assertExists(fetchedExposure, 'fetchedExposure should exist');
  assertEquals(fetchedExposure.normalField, 'Normal Value', 'normalField should be present');
  assert(!Object.hasOwn(fetchedExposure, 'hiddenField'), 'hiddenField should be stripped from GET response');
  assert(!Object.hasOwn(fetchedExposure, 'createOnlyField'), 'createOnlyField should be stripped from GET response');
  logSuccess('✓ GET: both hiddenField and createOnlyField stripped');

  // 14.3 PUT - verify both hidden and create-only fields stripped
  logStep('14.3 Update ExposureTestEntity - verify both fields stripped');
  const updatedExposure = await PUT(`/api/exposuretestentity/${exposureEntity.id}`, {
    normalField: 'Updated Normal Value',
  }) as ExposureTestEntity;
  assertEquals(updatedExposure.normalField, 'Updated Normal Value', 'normalField should be updated');
  assert(!Object.hasOwn(updatedExposure, 'hiddenField'), 'hiddenField should be stripped from PUT response');
  assert(!Object.hasOwn(updatedExposure, 'createOnlyField'), 'createOnlyField should be stripped from PUT response');
  logSuccess('✓ PUT: both hiddenField and createOnlyField stripped');

  // 14.4 List - verify both fields stripped from all items
  logStep('14.4 List ExposureTestEntities - verify both fields stripped');
  const exposureList = await GET<{ data: ExposureTestEntity[] }>('/api/exposuretestentity');
  assertArray(exposureList.data, 'exposureList.data should be array');
  assert(exposureList.data.length >= 1, `Should have at least 1 entity, got ${exposureList.data.length}`);
  for (const item of exposureList.data) {
    assert(!Object.hasOwn(item, 'hiddenField'), 'hiddenField should be stripped from list items');
    assert(!Object.hasOwn(item, 'createOnlyField'), 'createOnlyField should be stripped from list items');
  }
  logSuccess('✓ List: both hiddenField and createOnlyField stripped from all items');

  // 14.5 Filter on hiddenField - should return 400
  logStep('14.5 Filter on hiddenField - should return 400');
  const filterHiddenResult = await REQUEST(
    'GET',
    `/api/exposuretestentity?where=${encodeFilter({ field: 'hiddenField', op: 'eq', value: 'x' })}`,
  );
  assertEquals(filterHiddenResult.status, 400, 'Filtering on hiddenField should return 400');
  logSuccess('✓ Filtering on hiddenField returns 400');

  // 14.6 Filter on createOnlyField - should return 400
  logStep('14.6 Filter on createOnlyField - should return 400');
  const filterCreateOnlyResult = await REQUEST(
    'GET',
    `/api/exposuretestentity?where=${encodeFilter({ field: 'createOnlyField', op: 'eq', value: 'x' })}`,
  );
  assertEquals(filterCreateOnlyResult.status, 400, 'Filtering on createOnlyField should return 400');
  logSuccess('✓ Filtering on createOnlyField returns 400');

  // 14.7 Filter on normalField - should succeed
  logStep('14.7 Filter on normalField - should succeed');
  const filterNormalResult = await GET<{ data: ExposureTestEntity[]; pagination: { total: number } }>(
    `/api/exposuretestentity?where=${encodeFilter({ field: 'normalField', op: 'eq', value: 'Updated Normal Value' })}`,
  );
  assertArray(filterNormalResult.data, 'filterNormalResult.data');
  assert(filterNormalResult.data.length >= 1, `Should find at least 1 entity, got ${filterNormalResult.data.length}`);
  logSuccess('✓ Filtering on normalField works correctly');

  logSuccess('All field exposure tests passed!');

  // ========================================
  // 15. FIELD ACCEPTANCE CONTROL (input stripping)
  // ========================================
  logSection('15. Testing Field Acceptance Control (input stripping)');

  // 15.1 POST - verify neverAcceptedField stripped, createOnlyField accepted
  logStep('15.1 Create AcceptanceTestEntity - verify input stripping');
  const customId = crypto.randomUUID();
  const acceptanceEntity = await POST('/api/acceptancetestentity', {
    id: customId, // Should be accepted (primary key implicit accept: create)
    normalField: 'Normal Value',
    createOnlyField: 'Immutable Value',
    neverAcceptedField: 'This should be stripped and use default',
    createdAt: 9999999999999, // Should be stripped (implicit accept: never)
    updatedAt: 9999999999999, // Should be stripped (implicit accept: never)
  }) as AcceptanceTestEntity;

  assertExists(acceptanceEntity.id, 'acceptanceEntity.id should exist');
  assertEquals(acceptanceEntity.id, customId, 'Custom ID should be accepted on POST');
  assertEquals(acceptanceEntity.normalField, 'Normal Value', 'normalField should be accepted');
  assertEquals(acceptanceEntity.createOnlyField, 'Immutable Value', 'createOnlyField should be accepted on POST');
  assertEquals(acceptanceEntity.neverAcceptedField, 'server-generated', 'neverAcceptedField should use default value');
  assert(
    acceptanceEntity.createdAt !== 9999999999999,
    `createdAt (${acceptanceEntity.createdAt}) should be stripped (use DB default, not 9999999999999)`,
  );
  assert(
    acceptanceEntity.updatedAt !== 9999999999999,
    `updatedAt (${acceptanceEntity.updatedAt}) should be stripped (use DB default, not 9999999999999)`,
  );
  createdIds.acceptanceTestEntities.push(acceptanceEntity.id);
  logSuccess('✓ POST: neverAcceptedField/timestamps stripped, id/createOnlyField accepted');

  // 15.2 PUT - verify id, createOnlyField, neverAcceptedField, and timestamps all stripped
  logStep('15.2 Update AcceptanceTestEntity - verify input stripping');
  const originalCreateOnlyField = acceptanceEntity.createOnlyField;
  const originalCreatedAt = acceptanceEntity.createdAt;
  const updatedAcceptance = await PUT(`/api/acceptancetestentity/${acceptanceEntity.id}`, {
    id: crypto.randomUUID(), // Should be stripped (primary key implicit accept: create)
    normalField: 'Updated Normal Value',
    createOnlyField: 'This should be stripped', // Should be stripped (accept: create)
    neverAcceptedField: 'This should also be stripped', // Should be stripped (accept: never)
    createdAt: 1111111111111, // Should be stripped
    updatedAt: 1111111111111, // Should be stripped (but auto-updated)
  }) as AcceptanceTestEntity;

  assertEquals(updatedAcceptance.id, acceptanceEntity.id, 'ID should NOT change on PUT');
  assertEquals(updatedAcceptance.normalField, 'Updated Normal Value', 'normalField should be updated');
  assertEquals(updatedAcceptance.createOnlyField, originalCreateOnlyField, 'createOnlyField should NOT change on PUT');
  assertEquals(updatedAcceptance.neverAcceptedField, 'server-generated', 'neverAcceptedField should NOT change');
  assertEquals(updatedAcceptance.createdAt, originalCreatedAt, 'createdAt should NOT change');
  assert(
    updatedAcceptance.updatedAt !== 1111111111111,
    `updatedAt (${updatedAcceptance.updatedAt}) should be auto-updated, not from input (1111111111111)`,
  );
  assert(
    updatedAcceptance.updatedAt >= updatedAcceptance.createdAt,
    `updatedAt (${updatedAcceptance.updatedAt}) should be >= createdAt (${updatedAcceptance.createdAt})`,
  );
  logSuccess('✓ PUT: id/createOnlyField/neverAcceptedField/timestamps all stripped');

  // 15.3 Verify GET returns all visible fields correctly
  logStep('15.3 Get AcceptanceTestEntity - verify all fields visible');
  const fetchedAcceptance = await GET<AcceptanceTestEntity>(`/api/acceptancetestentity/${acceptanceEntity.id}`);
  assertExists(fetchedAcceptance, 'fetchedAcceptance should exist');
  assertEquals(fetchedAcceptance.id, customId, 'ID should match custom ID');
  assertEquals(fetchedAcceptance.normalField, 'Updated Normal Value', 'normalField should be present');
  assertEquals(fetchedAcceptance.createOnlyField, originalCreateOnlyField, 'createOnlyField should be present');
  assertEquals(fetchedAcceptance.neverAcceptedField, 'server-generated', 'neverAcceptedField should be visible');
  assertExists(fetchedAcceptance.createdAt, 'createdAt should be present');
  assertExists(fetchedAcceptance.updatedAt, 'updatedAt should be present');
  logSuccess('✓ GET: all fields visible (accept controls input, not output)');

  // 15.4 Test that timestamps are always stripped (implicit accept: never)
  logStep('15.4 Verify timestamps stripped on another entity');
  const timestampTestEntity = await POST('/api/acceptancetestentity', {
    normalField: 'Timestamp Test',
  }) as AcceptanceTestEntity;

  assertExists(timestampTestEntity.createdAt, 'createdAt should exist with DB default');
  assertExists(timestampTestEntity.updatedAt, 'updatedAt should exist with DB default');
  const now = Date.now();
  assert(
    Math.abs(timestampTestEntity.createdAt - now) < 5000,
    `createdAt (${timestampTestEntity.createdAt}) should be within 5000ms of now (${now}), diff: ${
      Math.abs(timestampTestEntity.createdAt - now)
    }`,
  );
  assert(
    Math.abs(timestampTestEntity.updatedAt - now) < 5000,
    `updatedAt (${timestampTestEntity.updatedAt}) should be within 5000ms of now (${now}), diff: ${
      Math.abs(timestampTestEntity.updatedAt - now)
    }`,
  );
  createdIds.acceptanceTestEntities.push(timestampTestEntity.id);
  logSuccess('✓ Timestamps automatically set by database, not from input');

  // 15.5 Verify minLength validation (Zod) rejects too-short values with HTTP 400
  logStep('15.5 Create with too-short normalField - verify minLength rejected (400)');
  const tooShortCreate = await REQUEST('POST', '/api/acceptancetestentity', {
    normalField: 'ab', // minLength is 3 - must be rejected
  });
  assertEquals(tooShortCreate.status, 400, 'POST with normalField shorter than minLength should return HTTP 400');

  // 15.6 Verify minLength validation also enforced on update
  logStep('15.6 Update with too-short normalField - verify minLength rejected (400)');
  const tooShortUpdate = await REQUEST('PUT', `/api/acceptancetestentity/${acceptanceEntity.id}`, {
    normalField: 'x', // minLength is 3 - must be rejected
  });
  assertEquals(tooShortUpdate.status, 400, 'PUT with normalField shorter than minLength should return HTTP 400');

  // 15.7 Verify a value at the minLength boundary is accepted
  logStep('15.7 Create with boundary-length normalField - verify accepted');
  const boundaryEntity = await POST('/api/acceptancetestentity', {
    normalField: 'abc', // exactly minLength 3 - must be accepted
  }) as AcceptanceTestEntity;
  assertEquals(boundaryEntity.normalField, 'abc', 'normalField at minLength boundary should be accepted');
  createdIds.acceptanceTestEntities.push(boundaryEntity.id);
  logSuccess('✓ minLength validation: too-short rejected (400) on create/update, boundary value accepted');

  // 15.8 Malformed JSON body is a client error, not a server error
  logStep('15.8 POST with malformed JSON body - verify rejected (400)');
  const malformedBody = await fetch(`${BASE_URL}/api/acceptancetestentity`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{ "normalField": ',
  });
  await malformedBody.text();
  assertEquals(malformedBody.status, 400, 'POST with a malformed JSON body should return HTTP 400');

  // 15.9 The same on update
  logStep('15.9 PUT with malformed JSON body - verify rejected (400)');
  const malformedUpdate = await fetch(`${BASE_URL}/api/acceptancetestentity/${boundaryEntity.id}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: 'not json at all',
  });
  await malformedUpdate.text();
  assertEquals(malformedUpdate.status, 400, 'PUT with a malformed JSON body should return HTTP 400');
  logSuccess('✓ Malformed JSON body rejected with 400 on create and update');

  logSuccess('All field acceptance tests passed!');

  // ========================================
  // 16. HOOK FILTER COMBINATION (beforeFindMany with and())
  // ========================================
  logSection('16. Testing beforeFindMany Hook Filter Combination');

  // The beforeFindMany hook in main.ts combines the REST filter with isNotNull(departmentId)
  // This test validates that WhereFilter is converted to SQL BEFORE the hook runs
  // If the bug exists (WhereFilter passed to hook), and() would silently fail

  // 16.1 Test filter combination works (REST filter + hook condition)
  logStep('16.1 Filter with hook combination (firstName filter + departmentId not null)');
  const hookFilterResult = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${encodeFilter({ field: 'firstName', op: 'eq', value: 'Jane' })}`,
  );
  assertArray(hookFilterResult.data, 'hookFilterResult.data');
  // Should find Jane (who has a department) - the hook adds isNotNull(departmentId)
  assertEquals(hookFilterResult.data.length, 1, 'Should find exactly 1 employee named Jane with a department');
  const janeFromHook = hookFilterResult.data[0] as Employee;
  assertEquals(janeFromHook.firstName, 'Jane', 'Should find Jane');
  assertExists(janeFromHook.departmentId, 'Jane should have a departmentId (hook condition)');
  logSuccess('✓ beforeFindMany hook successfully combined REST filter with SQL condition');

  // 16.2 Test that hook condition alone works (no REST filter)
  logStep('16.2 List without filter (hook adds departmentId not null)');
  const hookOnlyResult = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee`,
  );
  assertArray(hookOnlyResult.data, 'hookOnlyResult.data');
  // All returned employees should have departmentId (hook adds isNotNull condition)
  for (const emp of hookOnlyResult.data as Employee[]) {
    assertExists(emp.departmentId, `Employee ${emp.firstName} should have departmentId (hook condition)`);
  }
  logSuccess('✓ beforeFindMany hook condition works without REST filter');

  // 16.3 Test complex filter combination
  logStep('16.3 Complex filter with hook (AND group + hook condition)');
  const complexFilterResult = await GET<{ data: Employee[]; pagination: { total: number } }>(
    `/api/employee?where=${
      encodeFilter({
        and: [
          { field: 'firstName', op: 'in', value: ['Jane', 'Bob', 'Alice'] },
          { field: 'email', op: 'ilike', value: '%@example.com' },
        ],
      })
    }`,
  );
  assertArray(complexFilterResult.data, 'complexFilterResult.data');
  // All results should match the REST filter AND have departmentId
  for (const emp of complexFilterResult.data as Employee[]) {
    assert(['Jane', 'Bob', 'Alice'].includes(emp.firstName), `${emp.firstName} should be Jane, Bob, or Alice`);
    assert(emp.email.endsWith('@example.com'), `${emp.email} should end with @example.com`);
    assertExists(emp.departmentId, `Employee ${emp.firstName} should have departmentId (hook condition)`);
  }
  logSuccess('✓ Complex REST filter combined with hook SQL condition');

  logSuccess('All beforeFindMany hook tests passed!');

  // ========================================
  // 17. SOFT DELETE
  // ========================================
  logSection('17. Soft Delete');

  const rawSql = getSQL();

  // 17.1 Create — deletedAt must not be present (hidden field)
  logStep('17.1 Create a soft-delete entity');
  const sd = await POST('/api/softdeletetestentity', { code: 'SD-1', name: 'First' }) as Record<string, unknown>;
  assertExists(sd.id, 'sd.id');
  assertEquals('deletedAt' in sd, false, 'deletedAt must be hidden in responses');
  const sdId = sd.id as string;

  // 17.2 Soft delete — row physically persists with deleted_at set
  logStep('17.2 Soft delete the entity');
  await DELETE(`/api/softdeletetestentity/${sdId}`);
  const rows = await rawSql`SELECT deleted_at FROM soft_delete_test_entity WHERE id = ${sdId}`;
  assertEquals(rows.length, 1, 'row must still physically exist (soft, not hard, delete)');
  assert(rows[0].deleted_at !== null, 'deleted_at must be populated');

  // 17.3 List excludes it
  logStep('17.3 List excludes soft-deleted');
  const list = await GET<{ data: unknown[]; pagination: { total: number } }>('/api/softdeletetestentity');
  assertEquals(list.data.some((r) => (r as { id: string }).id === sdId), false, 'soft-deleted row must not be listed');

  // 17.4 Get by id → 404
  logStep('17.4 Get soft-deleted by id → 404');
  const getRes = await REQUEST('GET', `/api/softdeletetestentity/${sdId}`);
  assertEquals(getRes.status, 404, 'GET soft-deleted must be 404');

  // 17.5 Update locked → 404
  logStep('17.5 Update soft-deleted → 404');
  const putRes = await REQUEST('PUT', `/api/softdeletetestentity/${sdId}`, { name: 'Nope' });
  assertEquals(putRes.status, 404, 'PUT soft-deleted must be 404');

  // 17.6 Re-delete → 404
  logStep('17.6 Re-delete soft-deleted → 404');
  const delRes = await REQUEST('DELETE', `/api/softdeletetestentity/${sdId}`);
  assertEquals(delRes.status, 404, 'second DELETE must be 404');

  // 17.7 Partial unique index — same code can be reused after soft delete
  logStep('17.7 Reuse unique code after soft delete');
  const reused = await POST('/api/softdeletetestentity', { code: 'SD-1', name: 'Reused' }) as Record<string, unknown>;
  assertExists(reused.id, 'reused.id — soft-deleted row must not reserve the unique value');
  createdIds.softDeleteTestEntities = [reused.id as string];
  // two live rows with the same code must still be rejected - a unique violation is a conflict,
  // not a server error
  const dup = await REQUEST('POST', '/api/softdeletetestentity', { code: 'SD-1', name: 'Dup' });
  assertEquals(dup.status, 409, 'duplicate live unique code must be rejected with HTTP 409');

  // 17.8 Timestamp interaction
  logStep('17.8 Timestamps: createdAt preserved, deletedAt recent, updatedAt untouched by soft delete');
  const t = await POST('/api/softdeletetestentity', { code: 'SD-2', name: 'T' }) as Record<string, number | string>;
  const tId = t.id as string;
  const beforeRows = await rawSql`SELECT created_at, updated_at FROM soft_delete_test_entity WHERE id = ${tId}`;
  await DELETE(`/api/softdeletetestentity/${tId}`);
  const afterRows =
    await rawSql`SELECT created_at, updated_at, deleted_at FROM soft_delete_test_entity WHERE id = ${tId}`;
  assertEquals(Number(afterRows[0].created_at), Number(beforeRows[0].created_at), 'createdAt must not change');
  assertEquals(
    Number(afterRows[0].updated_at),
    Number(beforeRows[0].updated_at),
    'updatedAt must NOT advance on soft delete',
  );
  assert(Math.abs(Number(afterRows[0].deleted_at) - Date.now()) < 5000, 'deletedAt must be ~now');
  createdIds.softDeleteTestEntities.push(tId);

  // 17.9 Include excludes soft-deleted child (oneToMany propagation)
  logStep('17.9 ?include=childList excludes soft-deleted children');
  const parent = await POST('/api/softdeleteparent', { name: 'P1' }) as Record<string, unknown>;
  const parentId = parent.id as string;
  const childA = await POST('/api/softdeletechild', { parentId, name: 'A' }) as Record<string, unknown>;
  const childB = await POST('/api/softdeletechild', { parentId, name: 'B' }) as Record<string, unknown>;
  await DELETE(`/api/softdeletechild/${childA.id}`); // soft-delete one child
  const withChildren = await GET<Record<string, unknown>>(`/api/softdeleteparent/${parentId}?include=childList`);
  const childList = withChildren.childList as Array<{ id: string }>;
  assertEquals(childList.length, 1, 'only the live child must be included');
  assertEquals(childList[0].id, childB.id, 'the live child is B');

  // 17.10 many-to-many list excludes soft-deleted targets (read through the target domain)
  logStep('17.10 GET /:id/tagList excludes soft-deleted tags');
  const tag1 = await POST('/api/softdeletetag', { label: 'T1' }) as Record<string, unknown>;
  const tag2 = await POST('/api/softdeletetag', { label: 'T2' }) as Record<string, unknown>;
  await POST(`/api/softdeleteparent/${parentId}/tag`, { id: tag1.id });
  await POST(`/api/softdeleteparent/${parentId}/tag`, { id: tag2.id });
  await DELETE(`/api/softdeletetag/${tag1.id}`); // soft-delete one tag
  const tagList = await GET<Array<{ id: string }>>(`/api/softdeleteparent/${parentId}/tagList`);
  assertEquals(tagList.length, 1, 'only the live tag must be returned by the m2m list');
  assertEquals(tagList[0].id, tag2.id, 'the live tag is T2');

  // 17.11 manyToOne include resolves correctly: live child still resolves its (live) parent
  logStep('17.11 ?include=parent on a live child returns the parent');
  const childWithParent = await GET<Record<string, unknown>>(`/api/softdeletechild/${childB.id}?include=parent`);
  assertExists((childWithParent.parent as { id?: string })?.id, 'live child must resolve its parent');

  // 17.12 manyToOne include resolves to null when parent is soft-deleted
  logStep('17.12 ?include=parent resolves to null when parent is soft-deleted');
  // Use a dedicated parent so we do not disturb the parent/child/tag rows used above
  const orphanParent = await POST('/api/softdeleteparent', { name: 'OrphanParent' }) as Record<string, unknown>;
  const orphanParentId = orphanParent.id as string;
  const orphanChild = await POST('/api/softdeletechild', { parentId: orphanParentId, name: 'OrphanChild' }) as Record<
    string,
    unknown
  >;
  const orphanChildId = orphanChild.id as string;
  // Soft-delete the parent (UPDATE sets deleted_at; child FK row remains because soft-delete is not CASCADE)
  await DELETE(`/api/softdeleteparent/${orphanParentId}`);
  // The child is still live; its ?include=parent must resolve to null (parent is soft-deleted)
  const orphanChildWithParent = await GET<Record<string, unknown>>(
    `/api/softdeletechild/${orphanChildId}?include=parent`,
  );
  assertEquals(
    orphanChildWithParent.parent as null | { id?: string },
    null,
    'manyToOne include must resolve to null when the parent is soft-deleted',
  );
  logSuccess('✓ manyToOne include resolves to null for soft-deleted parent');
  // Track for cleanup (soft-deleted parent purged by db-clean; live child tracked)
  createdIds.softDeleteParents.push(orphanParentId);
  createdIds.softDeleteChildren.push(orphanChildId);

  createdIds.softDeleteParents = [parentId, orphanParentId];
  createdIds.softDeleteTags = [tag2.id as string];
  createdIds.softDeleteChildren = [childB.id as string, orphanChildId];

  logSuccess('Soft delete behavior verified');

  // ========================================
  // 18. NON-DEFAULT SCHEMA
  // ========================================
  logSection('18. Testing a Model in a Non-Default Schema');

  // AdvancedDemo declares "schema": "analytics". The Drizzle table is wrapped in
  // pgSchema('analytics'), so the DDL has to create the table there too - otherwise every
  // request fails with 'relation "analytics.advanced_demo" does not exist'.
  logStep('18.1 Create an AdvancedDemo record in the analytics schema');
  const advanced = await POST('/api/advanceddemo', {
    name: 'Schema Probe',
    isActive: true,
    optionalField1: 'first',
    optionalField2: 2,
  }) as Record<string, unknown>;
  assertExists(advanced.id, 'advanced.id');

  logStep('18.2 Read it back through the ORM');
  const advancedRead = await GET(`/api/advanceddemo/${advanced.id}`) as Record<string, unknown>;
  assertEquals(advancedRead.name, 'Schema Probe', 'record must be readable from the analytics schema');

  logStep('18.3 Verify the table physically lives in the analytics schema');
  const schemaRows = await rawSql`
    SELECT table_schema FROM information_schema.tables WHERE table_name = 'advanced_demo'
  `;
  assertEquals(schemaRows.length, 1, 'advanced_demo must exist exactly once');
  assertEquals(schemaRows[0].table_schema, 'analytics', 'advanced_demo must live in the analytics schema');

  await DELETE(`/api/advanceddemo/${advanced.id}`);
  logSuccess('✓ Non-default schema: DDL creates the table in analytics and CRUD works there');

  // ========================================
  // 19. REFERENTIAL ACTIONS
  // ========================================
  logSection('19. Testing Foreign Key Referential Actions');

  // IDCard.employeeId declares onDelete CASCADE and Employee.departmentId declares RESTRICT.
  // Without those actions on the generated schema both would silently fall back to NO ACTION.
  logStep('19.1 Deleting an employee cascades to its ID card');
  const fkDept = await POST('/api/department', {
    name: 'Referential Actions Dept',
    location: { type: 'Point', coordinates: [19.04, 47.49] },
  }) as Department;
  const fkEmployee = await POST('/api/employee', {
    firstName: 'Cascade',
    lastName: 'Probe',
    email: 'cascade.probe@example.com',
    departmentId: fkDept.id,
  }) as Employee;
  const fkCard = await POST('/api/idcard', {
    employeeId: fkEmployee.id,
    cardNumber: 'FK-001',
    issueDate: new Date('2024-01-01').getTime(),
    expiryDate: new Date('2029-01-01').getTime(),
  }) as IDCard;

  await DELETE(`/api/employee/${fkEmployee.id}`);
  const cascadedCard = await REQUEST('GET', `/api/idcard/${fkCard.id}`);
  assertEquals(cascadedCard.status, 404, 'onDelete CASCADE must remove the ID card with its employee');

  logStep('19.2 A department with employees cannot be deleted (RESTRICT)');
  const restrictEmployee = await POST('/api/employee', {
    firstName: 'Restrict',
    lastName: 'Probe',
    email: 'restrict.probe@example.com',
    departmentId: fkDept.id,
  }) as Employee;
  const restricted = await REQUEST('DELETE', `/api/department/${fkDept.id}`);
  assertEquals(restricted.status, 409, 'onDelete RESTRICT must refuse the delete with HTTP 409');

  // and it succeeds once nothing references it any more
  await DELETE(`/api/employee/${restrictEmployee.id}`);
  const allowed = await REQUEST('DELETE', `/api/department/${fkDept.id}`);
  assertEquals(allowed.status, 200, 'the department is deletable once no employee references it');

  // AdvancedDemo.relatedId declares onDelete NO ACTION. Both databases report that refusal as 23503
  // (foreign_key_violation) - CockroachDB even reports RESTRICT that way - and on a delete it means
  // the row is still referenced: a conflict, not a malformed request.
  logStep('19.3 A row still referenced through NO ACTION cannot be deleted (409)');
  const noActionTarget = await POST('/api/advanceddemo', {
    name: 'NO ACTION Target',
    optionalField1: 'first',
    optionalField2: 1,
  }) as Record<string, unknown>;
  const noActionSource = await POST('/api/advanceddemo', {
    name: 'NO ACTION Source',
    optionalField1: 'first',
    optionalField2: 1,
    relatedId: noActionTarget.id,
  }) as Record<string, unknown>;
  const stillReferenced = await REQUEST('DELETE', `/api/advanceddemo/${noActionTarget.id}`);
  assertEquals(stillReferenced.status, 409, 'deleting a still referenced row must answer HTTP 409');

  logStep('19.4 A reference to a missing row stays a client error (400)');
  const dangling = await REQUEST('POST', '/api/advanceddemo', {
    name: 'Dangling Reference',
    optionalField1: 'first',
    optionalField2: 1,
    relatedId: crypto.randomUUID(),
  });
  assertEquals(dangling.status, 400, 'a create referencing a missing row must answer HTTP 400');

  await DELETE(`/api/advanceddemo/${noActionSource.id}`);
  await DELETE(`/api/advanceddemo/${noActionTarget.id}`);
  logSuccess('✓ Referential actions: CASCADE removes the child; RESTRICT and NO ACTION block the parent delete');

  // ========================================
  // 20. AFTER HOOKS START ONCE THE TRANSACTION HAS COMMITTED
  // ========================================
  logSection('20. Testing after* Hooks Against the Transaction Outcome');

  // The hook records when it starts and whether a connection of its own can already read the row:
  // that is what a sync started from an after* hook sees.
  const hookStarts: string[] = [];
  const hookSawRow = new Map<string, boolean>();
  const probeDomain = new SkillDomain({
    afterCreate: async (skill: Skill): Promise<void> => {
      hookStarts.push(skill.name);
      const rows = await getSQL()`SELECT id FROM skill WHERE id = ${skill.id}`;
      hookSawRow.set(skill.name, rows.length === 1);
    },
  });
  const probeName = (label: string): string => `after-commit-${crypto.randomUUID().slice(0, 8)}-${label}`;
  const startsOf = (name: string): number => hookStarts.filter((started) => started === name).length;

  logStep('20.1 afterCreate sees the committed row from another connection');
  const committedName = probeName('committed');
  const committed = await withTransaction(async (tx) => {
    const skill = await probeDomain.create({ name: committedName }, tx);
    // Keep the transaction open: a hook started before COMMIT would find nothing
    await sleep(200);
    return skill;
  });
  await waitUntil(() => hookSawRow.has(committedName), 'afterCreate of the committed row');
  assertEquals(hookSawRow.get(committedName), true, 'afterCreate must start after COMMIT');

  logStep('20.2 A rolled-back transaction drops its after* hooks');
  const rolledBackName = probeName('rolled-back');
  const rollbackError = await withTransaction(async (tx) => {
    await probeDomain.create({ name: rolledBackName }, tx);
    throw new Error('rollback probe');
  }).catch((error: unknown) => error);
  assert(rollbackError instanceof Error && rollbackError.message === 'rollback probe', 'the rollback error surfaces');
  await sleep(300);
  assertEquals(startsOf(rolledBackName), 0, 'a rolled-back create must not run afterCreate');

  logStep('20.3 A retried attempt drops the hooks of the failed one');
  const retriedName = probeName('retried');
  let attempts = 0;
  const retried = await withTransaction(async (tx) => {
    const skill = await probeDomain.create({ name: retriedName }, tx);
    attempts++;
    if (attempts === 1) {
      // What PostgreSQL and CockroachDB raise on a serialization conflict
      throw Object.assign(new Error('serialization probe'), { code: '40001' });
    }
    return skill;
  });
  await waitUntil(() => hookSawRow.has(retriedName), 'afterCreate of the retried create');
  await sleep(100);
  assertEquals(attempts, 2, 'the serialization failure is retried');
  assertEquals(startsOf(retriedName), 1, 'afterCreate runs once, for the attempt that committed');

  logStep('20.4 A savepoint hands its hooks to the parent, a failed savepoint drops them');
  const parentName = probeName('parent');
  const nestedName = probeName('nested');
  const failedNestedName = probeName('nested-failed');
  const nestedIds = await withTransaction(async (tx) => {
    const parent = await probeDomain.create({ name: parentName }, tx);
    const nested = await withNestedTransaction(tx, (savepoint) => probeDomain.create({ name: nestedName }, savepoint));
    await withNestedTransaction(tx, async (savepoint) => {
      await probeDomain.create({ name: failedNestedName }, savepoint);
      throw new Error('savepoint probe');
    }).catch(() => undefined);
    // Neither hook may start while the outer transaction is still open
    await sleep(200);
    return [parent.id, nested.id];
  });
  await waitUntil(
    () => hookSawRow.has(parentName) && hookSawRow.has(nestedName),
    'afterCreate of the parent and the nested create',
  );
  await sleep(100);
  assertEquals(
    hookStarts.filter((name) => [parentName, nestedName, failedNestedName].includes(name)),
    [parentName, nestedName],
    'hooks start in scheduling order, without the rolled-back savepoint',
  );
  assertEquals(hookSawRow.get(parentName), true, 'the parent row is committed when its hook starts');
  assertEquals(hookSawRow.get(nestedName), true, 'the nested row is committed with the outer transaction');

  logStep('20.5 An after* hook on a transaction COG did not open fails loudly');
  const foreignName = probeName('foreign');
  const foreignError = await withoutTransaction()
    .transaction((tx) => probeDomain.create({ name: foreignName }, tx))
    .catch((error: unknown) => error);
  assert(
    foreignError instanceof Error && foreignError.message.includes('withTransaction()'),
    'scheduling on a foreign transaction must throw',
  );
  const foreignRows = await getSQL()`SELECT id FROM skill WHERE name = ${foreignName}`;
  assertEquals(foreignRows.length, 0, 'the refused create is rolled back with its transaction');

  logStep('20.6 A read without a transaction starts its after* hook right away');
  const readHookIds: string[] = [];
  const readDomain = new SkillDomain({
    afterFindById: (skill: Skill | null): Promise<void> => {
      if (skill) readHookIds.push(skill.id);
      return Promise.resolve();
    },
  });
  await readDomain.findById(committed.id);
  await waitUntil(() => readHookIds.includes(committed.id), 'afterFindById of a read without a transaction');

  for (const id of [committed.id, retried.id, ...nestedIds]) {
    await DELETE(`/api/skill/${id}`);
  }
  logSuccess('✓ after* hooks start after COMMIT; rollback, retry and a failed savepoint drop them');

  // ========================================
  // 21. JUNCTION HOOKS REGISTERED THROUGH initializeGenerated
  // ========================================
  logSection('21. Testing Junction Hooks Registered Through initializeGenerated');

  // src/main.ts passes skillListJunctionHooks inside domainHooks.employee; the hooks record their calls,
  // and the middleware sets someString on every request.
  logStep('21.1 Adding a skill over REST runs the add hooks with the request context');
  const junctionEmployee = await POST('/api/employee', {
    firstName: 'Junction',
    lastName: 'Probe',
    email: `junction.${crypto.randomUUID().slice(0, 8)}@example.com`,
    departmentId: createdIds.departments[0],
  }) as Employee;
  const junctionSkillId = createdIds.skills[0];
  hookCalls.length = 0;
  await POST(`/api/employee/${junctionEmployee.id}/skill`, { id: junctionSkillId });
  await waitUntil(() => hookCalls.some((call) => call.hook === 'skillList.afterAddJunction'), 'afterAddJunction');
  const junctionCalls = () => hookCalls.filter((call) => call.hook.startsWith('skillList.'));
  assertEquals(
    junctionCalls().map((call) => call.hook),
    [
      'skillList.beforeAddJunction',
      'skillList.preAddJunction',
      'skillList.postAddJunction',
      'skillList.afterAddJunction',
    ],
    'the junction hooks from initializeGenerated must run, in lifecycle order',
  );
  assert(
    junctionCalls().every((call) => typeof call.context?.someString === 'string'),
    'every junction hook must receive the request context',
  );

  logStep('21.2 Removing it runs the remove hooks');
  hookCalls.length = 0;
  const removedLink = await REQUEST('DELETE', `/api/employee/${junctionEmployee.id}/skill`, { id: junctionSkillId });
  assertEquals(removedLink.status, 200, 'removing the link succeeds');
  await waitUntil(() => hookCalls.some((call) => call.hook === 'skillList.afterRemoveJunction'), 'afterRemoveJunction');
  assertEquals(
    junctionCalls().map((call) => call.hook),
    [
      'skillList.beforeRemoveJunction',
      'skillList.preRemoveJunction',
      'skillList.postRemoveJunction',
      'skillList.afterRemoveJunction',
    ],
    'the remove hooks must run, in lifecycle order',
  );

  await DELETE(`/api/employee/${junctionEmployee.id}`);
  logSuccess('✓ Junction hooks registered through initializeGenerated run, with the request context');

  // ========================================
  // 22. FILTER VALIDATION IN THE DOMAIN
  // ========================================
  logSection('22. Testing Filter Validation in the Domain');

  // The domain used to drop a condition it could not apply, so the filter matched every row.
  logStep('22.1 A filter on an unknown field is refused');
  const unknownField = await skillDomain.findMany(undefined, { where: { field: 'nope', op: 'eq', value: 1 } })
    .catch((error: unknown) => error);
  assert(unknownField instanceof InvalidFilterException, 'an unknown field must raise InvalidFilterException');

  logStep('22.2 A filter on a hidden field is refused');
  const hiddenField = await exposuretestentityDomain.findMany(undefined, {
    where: { field: 'hiddenField', op: 'eq', value: 'secret' },
  }).catch((error: unknown) => error);
  assert(hiddenField instanceof InvalidFilterException, 'a hidden field must raise InvalidFilterException');

  logStep('22.3 An operator the field type does not support is refused');
  const unsupportedOperator = await skillDomain.findMany(undefined, { where: { field: 'name', op: 'gt', value: 'a' } })
    .catch((error: unknown) => error);
  assert(
    unsupportedOperator instanceof InvalidFilterException,
    'gt on a string field must raise InvalidFilterException',
  );

  logStep('22.4 A SQL condition on a hidden column still works for server-side code');
  const hiddenValue = `hidden-${crypto.randomUUID()}`;
  const sqlProbe = await POST('/api/exposuretestentity', {
    normalField: 'SQL filter probe',
    hiddenField: hiddenValue,
  }) as ExposureTestEntity;
  const bySql = await exposuretestentityDomain.findMany(undefined, {
    where: eq(exposuretestentityTable.hiddenField, hiddenValue),
  });
  assertEquals(bySql.data.map((row) => row.id), [sqlProbe.id], 'the SQL condition selects exactly the probe row');
  await DELETE(`/api/exposuretestentity/${sqlProbe.id}`);
  logSuccess('✓ The domain refuses filters it cannot apply; SQL conditions reach hidden columns');

  // ========================================
  // 23. REQUEST CONTEXT IN RELATION INCLUDES
  // ========================================
  logSection('23. Testing the Request Context in Relation Includes');

  // The hooks of an included model - tenant scoping, say - must run with the context of the request
  // that included it. src/main.ts records the department and skill find hooks; John has a department
  // and two skills.
  const contextOf = (hook: string): Record<string, unknown> | undefined =>
    hookCalls.find((call) => call.hook === hook)?.context;

  logStep('23.1 GET by id: the included department and skills receive the request context');
  hookCalls.length = 0;
  await GET(`/api/employee/${john.id}?include=department,skillList`);
  assertEquals(typeof contextOf('department.beforeFindById')?.someString, 'string', 'the department include gets it');
  assertEquals(typeof contextOf('skill.beforeFindMany')?.someString, 'string', 'the skillList include gets it');

  logStep('23.2 GET list: the batched includes receive it too');
  hookCalls.length = 0;
  const johnOnly = encodeURIComponent(encodeFilter({ field: 'id', op: 'eq', value: john.id }));
  await GET(`/api/employee?where=${johnOnly}&include=department,skillList`);
  assertEquals(typeof contextOf('department.beforeFindMany')?.someString, 'string', 'the department include gets it');
  assertEquals(typeof contextOf('skill.beforeFindMany')?.someString, 'string', 'the skillList include gets it');
  logSuccess('✓ Relation includes hand the request context to the related domains');

  // ========================================
  // 24. MANY-TO-MANY LIST THROUGH THE PARENT AND TARGET DOMAINS
  // ========================================
  logSection('24. Testing the Many-to-Many List Through the Domains');

  // GET /:id/<relation>List used to read the targets with a direct join: neither the parent's nor the
  // target's hooks ran, and the target's hidden fields were returned.
  logStep("24.1 The target domain's find hooks run with the request context");
  hookCalls.length = 0;
  const johnSkillList = await GET<Skill[]>(`/api/employee/${john.id}/skillList`);
  assertEquals(johnSkillList.length, 2, 'John still has his two skills');
  assertEquals(typeof contextOf('skill.beforeFindMany')?.someString, 'string', 'the skill domain gets the context');

  logStep('24.2 The list of an employee that does not exist answers 404');
  const missingParent = await REQUEST('GET', `/api/employee/${crypto.randomUUID()}/skillList`);
  assertEquals(missingParent.status, 404, 'a missing parent is a 404, not an empty list');
  logSuccess('✓ The many-to-many list reads through the parent and target domains');

  // ========================================
  // 25. ARRAY COLUMNS, VALUE DEFAULTS, SHARED ENUMS AND UTF-8 FILTERS
  // ========================================
  logSection('25. Testing Array Columns, Value Defaults, Shared Enums and UTF-8 Filters');

  // .array() used to come after .notNull()/.default(), and drizzle's array builder keeps none of
  // the base's modifiers: a required array column was nullable and lost its default.
  logStep('25.1 A required array column is NOT NULL; array and jsonb defaults are values');
  const demoColumns = await rawSql`
    SELECT column_name, is_nullable FROM information_schema.columns
    WHERE table_name = 'data_type_demo' AND column_name IN ('required_tags_array', 'jsonb_list_field')
  `;
  assertEquals(demoColumns.length, 2, 'both columns exist');
  for (const column of demoColumns) {
    assertEquals(column.is_nullable, 'NO', `${column.column_name} must be NOT NULL`);
  }
  const demo = await POST('/api/datatypedemo', {}) as Record<string, unknown>;
  assertEquals(demo.requiredTagsArray, [], 'the array default is an empty array');
  assertEquals(demo.jsonbListField, [], 'the jsonb default is an empty JSON array, not the string "[]"');
  assertEquals(demo.quotedTextField, `it's "quoted"`, 'a string default with quotes survives code generation');
  const nullArray = await REQUEST('POST', '/api/datatypedemo', { requiredTagsArray: null });
  assertEquals(nullArray.status, 400, 'null for a required array column is refused');
  await DELETE(`/api/datatypedemo/${demo.id}`);
  logSuccess('✓ Array modifiers hold, value defaults are stored as values');

  // Priority is declared by DataTypeDemo and AdvancedDemo, Status only by DataTypeDemo; both live in
  // schema/enums.ts once, and AdvancedDemo uses an enum it does not declare.
  logStep('25.2 An enum declared by two models, and one used by a model that does not declare it');
  const enumDemo = await POST('/api/advanceddemo', {
    name: 'Enum Probe',
    optionalField1: 'first',
    optionalField2: 2,
    priority: 'high',
    status: 'active',
  }) as Record<string, unknown>;
  assertEquals(enumDemo.priority, 'high', 'the shared Priority enum is accepted');
  assertEquals(enumDemo.status, 'active', "DataTypeDemo's Status enum is usable from AdvancedDemo");
  const badEnum = await REQUEST('POST', '/api/advanceddemo', {
    name: 'Enum Probe',
    optionalField1: 'first',
    optionalField2: 2,
    status: 'nope',
  });
  assertEquals(badEnum.status, 400, 'a value outside the enum is refused');
  await DELETE(`/api/advanceddemo/${enumDemo.id}`);
  logSuccess('✓ Shared enums work across models');

  // The where parameter was decoded with atob(), which yields latin-1: every non-ASCII character was
  // garbled and the filter silently matched nothing.
  logStep('25.3 Filters with non-ASCII values, in base64url and in standard base64');
  const accentedName = 'Árvíztűrő tükörfúrógép';
  const accentedSkill = await POST('/api/skill', { name: accentedName }) as Skill;
  createdIds.skills.push(accentedSkill.id);
  const byAccentedName = { field: 'name', op: 'eq', value: accentedName } as const;
  const viaBase64url = await GET<{ data: Skill[] }>(`/api/skill?where=${encodeFilter(byAccentedName)}`);
  assertEquals(viaBase64url.data.map((skill) => skill.id), [accentedSkill.id], 'base64url (encodeFilter) matches');
  const utf8Bytes = new TextEncoder().encode(JSON.stringify(byAccentedName));
  const standardBase64 = btoa(Array.from(utf8Bytes, (byte) => String.fromCharCode(byte)).join(''));
  const viaBase64 = await GET<{ data: Skill[] }>(`/api/skill?where=${encodeURIComponent(standardBase64)}`);
  assertEquals(viaBase64.data.map((skill) => skill.id), [accentedSkill.id], 'padded standard base64 matches');
  const byPrefix = await GET<{ data: Skill[] }>(
    `/api/skill?where=${encodeFilter({ field: 'name', op: 'like', value: 'Árvíz%' })}`,
  );
  assertEquals(byPrefix.data.map((skill) => skill.id), [accentedSkill.id], 'a like pattern with accents matches');
  const notUtf8 = await REQUEST('GET', `/api/skill?where=${encodeURIComponent(btoa('\xff\xfe'))}`);
  assertEquals(notUtf8.status, 400, 'bytes that are not UTF-8 are a 400');
  logSuccess('✓ Filters carry UTF-8 values');

  // ========================================
  // 26. TRUSTED WRITES
  // ========================================
  logSection('26. Testing Trusted Writes (options.trusted)');

  // accept guards outside input. Server code that writes its own value into an accept: "never" field
  // (or a create-only field on update) passes { trusted: true } and keeps every hook; the columns COG
  // manages stay out of reach, and the REST layer never sets the option.
  const trustedHooks: string[] = [];
  let trustedBeforeUpdateInput: Record<string, unknown> | undefined;
  const trustedDomain = new AcceptanceTestEntityDomain({
    beforeUpdate: (_id, rawInput) => {
      trustedHooks.push('beforeUpdate');
      trustedBeforeUpdateInput = rawInput as Record<string, unknown>;
      return Promise.resolve(rawInput as Record<string, unknown>);
    },
    preUpdate: (_id, input) => {
      trustedHooks.push('preUpdate');
      return Promise.resolve(input);
    },
    postUpdate: (_id, _input, result) => {
      trustedHooks.push('postUpdate');
      return Promise.resolve(result);
    },
    afterUpdate: () => {
      trustedHooks.push('afterUpdate');
      return Promise.resolve();
    },
  });

  logStep('26.1 A trusted create writes an accept: "never" field, but not a timestamp');
  const trustedCreated = await withTransaction((tx) =>
    trustedDomain.create({ normalField: 'trusted', neverAcceptedField: 'server-set', createdAt: 1 }, tx, {
      trusted: true,
    })
  );
  createdIds.acceptanceTestEntities.push(trustedCreated.id);
  assertEquals(trustedCreated.neverAcceptedField, 'server-set', 'the never field is written');
  assert(trustedCreated.createdAt !== 1, 'createdAt stays managed by COG');

  logStep('26.2 An update without options still strips it');
  const untrustedUpdated = await withTransaction((tx) =>
    trustedDomain.update(trustedCreated.id, { neverAcceptedField: 'outside', createOnlyField: 'outside' }, tx)
  );
  assertEquals(untrustedUpdated.neverAcceptedField, 'server-set', 'the never field is unchanged');
  assertEquals(untrustedUpdated.createOnlyField, null, 'the create-only field is unchanged');

  logStep('26.3 A trusted update writes never and create-only fields, keeps the id and runs every hook');
  // 26.2's afterUpdate starts after its COMMIT, not awaited: let it land before the list is reset,
  // or it shows up among 26.3's hooks
  await waitUntil(() => trustedHooks.includes('afterUpdate'), 'afterUpdate of the update without options');
  trustedHooks.length = 0;
  const trustedUpdated = await withTransaction((tx) =>
    trustedDomain.update(
      trustedCreated.id,
      {
        neverAcceptedField: 'server-updated',
        createOnlyField: 'rewritten',
        id: crypto.randomUUID(),
      },
      tx,
      { trusted: true },
    )
  );
  assertEquals(trustedUpdated.id, trustedCreated.id, 'the primary key stays out of reach');
  assertEquals(trustedUpdated.neverAcceptedField, 'server-updated', 'the never field is written');
  assertEquals(trustedUpdated.createOnlyField, 'rewritten', 'the create-only field is written');
  assertEquals(trustedBeforeUpdateInput?.neverAcceptedField, 'server-updated', 'beforeUpdate sees the field');
  // afterUpdate starts after COMMIT, not awaited - it may already be in the list
  assertEquals(trustedHooks.slice(0, 3), ['beforeUpdate', 'preUpdate', 'postUpdate'], 'the hooks ran in order');
  await waitUntil(() => trustedHooks.includes('afterUpdate'), 'afterUpdate of the trusted update');

  logStep('26.4 REST POST and PUT still strip the field');
  const restCreated = await POST('/api/acceptancetestentity', {
    normalField: 'rest',
    neverAcceptedField: 'from-client',
  }) as AcceptanceTestEntity;
  createdIds.acceptanceTestEntities.push(restCreated.id);
  assertEquals(restCreated.neverAcceptedField, 'server-generated', 'POST keeps the default');
  const restUpdated = await PUT(`/api/acceptancetestentity/${restCreated.id}`, {
    neverAcceptedField: 'from-client',
  }) as AcceptanceTestEntity;
  assertEquals(restUpdated.neverAcceptedField, 'server-generated', 'PUT does not write it');
  logSuccess('✓ Trusted writes lift accept for server code only, with every hook');

  // ========================================
  // 27. WRITE HOOK META: TRUSTED AND THE OPEN TRANSACTION
  // ========================================
  logSection('27. Testing the Write Hook Meta (trusted, tx)');

  // Every KeyedNote of sections 27-31 starts with this prefix; the end of section 31 removes them
  const notePrefix = `note-${crypto.randomUUID().slice(0, 8)}`;
  let noteCount = 0;
  const nextSlug = (label: string): string => `${notePrefix}-${label}-${++noteCount}`;
  type TenantVars = { tenant?: string };

  logStep('27.1 Every write hook receives meta.trusted');
  const trustSeen: string[] = [];
  const record = (hook: string, meta: WriteHookMeta): void => {
    trustSeen.push(`${hook}:${meta.trusted}`);
  };
  const trustProbe = new KeyedNoteDomain<TenantVars>({
    beforeCreate: (rawInput, _context, meta) => {
      record('beforeCreate', meta);
      return Promise.resolve(rawInput as Record<string, unknown>);
    },
    preCreate: (input, _rawInput, _tx, _context, meta) => {
      record('preCreate', meta);
      return Promise.resolve(input);
    },
    postCreate: (_input, result, _rawInput, _tx, _context, meta) => {
      record('postCreate', meta);
      return Promise.resolve(result);
    },
    afterCreate: (_result, _rawInput, _context, meta) => {
      record('afterCreate', meta);
      return Promise.resolve();
    },
    beforeUpdate: (_id, rawInput, _context, meta) => {
      record('beforeUpdate', meta);
      return Promise.resolve(rawInput as Record<string, unknown>);
    },
    preUpdate: (_id, input, _rawInput, _tx, _context, meta) => {
      record('preUpdate', meta);
      return Promise.resolve(input);
    },
    postUpdate: (_id, _input, result, _rawInput, _tx, _context, meta) => {
      record('postUpdate', meta);
      return Promise.resolve(result);
    },
    afterUpdate: (_result, _rawInput, _context, meta) => {
      record('afterUpdate', meta);
      return Promise.resolve();
    },
    beforeDelete: (_id, _context, meta) => {
      record('beforeDelete', meta);
      return Promise.resolve();
    },
    preDelete: (id, _tx, _context, meta) => {
      record('preDelete', meta);
      return Promise.resolve({ id });
    },
    postDelete: (_id, result, _tx, _context, meta) => {
      record('postDelete', meta);
      return Promise.resolve(result);
    },
    afterDelete: (_result, _context, meta) => {
      record('afterDelete', meta);
      return Promise.resolve();
    },
  });
  const writeHooks = ['Create', 'Update', 'Delete'].flatMap((operation) =>
    ['before', 'pre', 'post', 'after'].map((stage) => `${stage}${operation}`)
  );
  for (const trusted of [true, false]) {
    trustSeen.length = 0;
    const slug = nextSlug(`trust-${trusted}`);
    const options = trusted ? { trusted: true } : undefined;
    await withTransaction(async (tx) => {
      await trustProbe.create({ slug, tenant: 'a' }, tx, options);
      await trustProbe.update(slug, { body: 'changed' }, tx, options);
      await trustProbe.delete(slug, tx, options);
    });
    await waitUntil(() => trustSeen.includes('afterDelete:' + trusted), `after* hooks with trusted ${trusted}`);
    assertEquals(trustSeen.toSorted(), writeHooks.map((hook) => `${hook}:${trusted}`).toSorted());
  }

  logStep("27.2 A hook's own domain call without options sees trusted false");
  const nestedTrust: boolean[] = [];
  const innerProbe = new KeyedNoteDomain({
    beforeUpdate: (_id, rawInput, _context, meta) => {
      nestedTrust.push(meta.trusted);
      return Promise.resolve(rawInput as Record<string, unknown>);
    },
  });
  const outerProbe = new KeyedNoteDomain({
    postCreate: async (_input, result, _rawInput, tx) => {
      await innerProbe.update(result.slug, { body: 'written by a hook' }, tx);
      return result;
    },
  });
  const nestedSlug = nextSlug('nested');
  await withTransaction((tx) => outerProbe.create({ slug: nestedSlug, tenant: 'a' }, tx, { trusted: true }));
  assertEquals(nestedTrust, [false], 'trusted is not inherited');

  logStep('27.3 REST POST, PUT and DELETE pass trusted false');
  hookCalls.length = 0;
  const restSlug = nextSlug('rest');
  await POST('/api/keyednote', { slug: restSlug, tenant: 'a' });
  await PUT(`/api/keyednote/${restSlug}`, { body: 'over REST' });
  await DELETE(`/api/keyednote/${restSlug}`);
  for (const hook of ['keyednote.beforeCreate', 'keyednote.beforeUpdate', 'keyednote.beforeDelete']) {
    assertEquals(hookCalls.find((call) => call.hook === hook)?.context?.trusted, false, hook);
  }

  logStep('27.4 before* reads through meta.tx a row this uncommitted transaction created');
  const seenThroughTx: Record<string, number> = {};
  const seenOutside: Record<string, number> = {};
  const countRows = async (slug: string, tx: DbTransaction, hook: string): Promise<void> => {
    seenThroughTx[hook] = (await tx.select().from(keyednoteTable).where(eq(keyednoteTable.slug, slug))).length;
    seenOutside[hook] =
      (await withoutTransaction().select().from(keyednoteTable).where(eq(keyednoteTable.slug, slug))).length;
  };
  const txProbe = new KeyedNoteDomain({
    beforeUpdate: async (id, rawInput, _context, meta) => {
      await countRows(id, meta.tx, 'beforeUpdate');
      return rawInput as Record<string, unknown>;
    },
    beforeDelete: async (id, _context, meta) => {
      await countRows(id, meta.tx, 'beforeDelete');
    },
  });
  await withTransaction(async (tx) => {
    const slug = nextSlug('uncommitted');
    await txProbe.create({ slug, tenant: 'a' }, tx);
    await txProbe.update(slug, { body: 'still uncommitted' }, tx);
    await txProbe.delete(slug, tx);
  });
  assertEquals(seenThroughTx, { beforeUpdate: 1, beforeDelete: 1 }, 'meta.tx sees the uncommitted row');
  assertEquals(seenOutside, { beforeUpdate: 0, beforeDelete: 0 }, 'a second connection does not');

  logStep('27.5 A pool of one: a REST update whose beforeUpdate reads through meta.tx completes');
  const poolOfOne = await new Deno.Command(Deno.execPath(), {
    args: ['run', '-A', new URL('./pool-of-one.ts', import.meta.url).pathname],
    stdout: 'piped',
    stderr: 'piped',
  }).output();
  assertEquals(poolOfOne.code, 0, new TextDecoder().decode(poolOfOne.stderr));
  logSuccess('✓ Write hooks see trusted and the open transaction');

  // ========================================
  // 28. CONDITIONAL UPDATE AND INCREMENT
  // ========================================
  logSection('28. Testing Conditional Updates and Increments (onlyIf, increment)');

  const conditionHooks: string[] = [];
  const conditionProbe = new KeyedNoteDomain({
    preUpdate: async (_id, input, _rawInput, tx) => {
      conditionHooks.push('preUpdate');
      // A write of the hook itself: the savepoint has to undo it when the condition fails
      if (input.body === 'with a side effect') {
        await keyednoteDomain.create({ slug: `${notePrefix}-side-effect`, tenant: 'a' }, tx);
      }
      return input;
    },
    postUpdate: (_id, _input, result) => {
      conditionHooks.push('postUpdate');
      return Promise.resolve(result);
    },
    afterUpdate: () => {
      conditionHooks.push('afterUpdate');
      return Promise.resolve();
    },
  });
  const conditionSlug = nextSlug('condition');
  await withTransaction((tx) => keyednoteDomain.create({ slug: conditionSlug, tenant: 'a' }, tx));

  logStep('28.1 onlyIf that matches updates the row');
  const published = await withTransaction((tx) =>
    conditionProbe.update(conditionSlug, { status: 'published' }, tx, {
      onlyIf: { field: 'status', op: 'eq', value: 'draft' },
    })
  );
  assertEquals(published.status, 'published');
  // Its afterUpdate starts after COMMIT, not awaited: let it land before the list is reset for 28.2
  await waitUntil(() => conditionHooks.includes('afterUpdate'), 'afterUpdate of 28.1');

  logStep('28.2 onlyIf that does not match: ConditionFailedException, the row unchanged, no post* or after*');
  conditionHooks.length = 0;
  const notDraft = await withTransaction((tx) =>
    conditionProbe.update(conditionSlug, { status: 'archived' }, tx, {
      onlyIf: { field: 'status', op: 'eq', value: 'draft' },
    })
  ).catch((error: unknown) => error);
  assert(notDraft instanceof ConditionFailedException, 'a row that does not match raises ConditionFailedException');
  assertEquals((await keyednoteDomain.findById(conditionSlug))?.status, 'published', 'the row is unchanged');
  await sleep(200);
  assertEquals(conditionHooks, ['preUpdate'], 'post* and after* do not run');

  logStep('28.3 onlyIf on a missing row: NotFoundException');
  const missing = await withTransaction((tx) =>
    conditionProbe.update(`${notePrefix}-missing`, { status: 'archived' }, tx, {
      onlyIf: { field: 'status', op: 'eq', value: 'draft' },
    })
  ).catch((error: unknown) => error);
  assert(missing instanceof NotFoundException, 'a missing row raises NotFoundException');

  logStep('28.4 The caller catches the failure and commits: the hook writes are gone with the savepoint');
  conditionHooks.length = 0;
  await withTransaction(async (tx) => {
    const failed = await conditionProbe.update(conditionSlug, { body: 'with a side effect' }, tx, {
      onlyIf: eq(keyednoteTable.status, 'draft'),
    }).catch((error: unknown) => error);
    assert(failed instanceof ConditionFailedException, 'the condition fails');
  });
  assertEquals(await keyednoteDomain.findById(`${notePrefix}-side-effect`), null, "pre*'s row was rolled back");
  await sleep(200);
  assertEquals(conditionHooks, ['preUpdate'], 'no after* hook ran');

  logStep('28.5 onlyIf on a hidden field: the WhereFilter form is refused, the SQL form works');
  const hiddenProbe = await POST('/api/exposuretestentity', {
    normalField: 'onlyIf probe',
    hiddenField: 'secret',
  }) as ExposureTestEntity;
  const hiddenFilter = await withTransaction((tx) =>
    exposuretestentityDomain.update(hiddenProbe.id, { normalField: 'changed' }, tx, {
      onlyIf: { field: 'hiddenField', op: 'eq', value: 'secret' },
    })
  ).catch((error: unknown) => error);
  assert(hiddenFilter instanceof InvalidFilterException, 'a hidden field is refused in a WhereFilter');
  const hiddenSql = await withTransaction((tx) =>
    exposuretestentityDomain.update(hiddenProbe.id, { normalField: 'changed' }, tx, {
      onlyIf: eq(exposuretestentityTable.hiddenField, 'secret'),
    })
  );
  assertEquals(hiddenSql.normalField, 'changed', 'the SQL form applies');
  await DELETE(`/api/exposuretestentity/${hiddenProbe.id}`);

  logStep('28.6 Two parallel increments add up');
  const counterSlug = nextSlug('counter');
  await withTransaction((tx) => keyednoteDomain.create({ slug: counterSlug, tenant: 'a' }, tx));
  await Promise.all(
    [1, 2].map(() => withTransaction((tx) => keyednoteDomain.update(counterSlug, {}, tx, { increment: { views: 1 } }))),
  );
  assertEquals((await keyednoteDomain.findById(counterSlug))?.views, 2, 'both increments are counted');

  logStep('28.7 increment with onlyIf stops at the limit');
  for (let attempt = 0; attempt < 5; attempt++) {
    await withTransaction((tx) =>
      keyednoteDomain.update(counterSlug, {}, tx, { increment: { views: 1 }, onlyIf: lt(keyednoteTable.views, 4) })
    ).catch((error: unknown) => {
      assert(error instanceof ConditionFailedException, 'past the limit the condition fails');
    });
  }
  assertEquals((await keyednoteDomain.findById(counterSlug))?.views, 4, 'the counter stopped at 4');

  logStep('28.8 increment of a non-numeric field, or of a field the input also sets, is refused');
  const notNumeric = await withTransaction((tx) =>
    keyednoteDomain.update(counterSlug, {}, tx, { increment: { status: 1 } as never })
  ).catch((error: unknown) => error);
  assert(notNumeric instanceof DomainException, 'a non-numeric field is refused');
  const bothWays = await withTransaction((tx) =>
    keyednoteDomain.update(counterSlug, { views: 10 }, tx, { increment: { views: 1 } })
  ).catch((error: unknown) => error);
  assert(bothWays instanceof DomainException, 'set and incremented at once is refused');
  assertEquals((await keyednoteDomain.findById(counterSlug))?.views, 4, 'neither changed the row');

  logStep('28.9 REST: a ConditionFailedException thrown by a hook answers 409');
  const conflict = await REQUEST('PUT', `/api/keyednote/${counterSlug}`, { status: 'conflict-probe' });
  assertEquals(conflict.status, 409);
  logSuccess('✓ Conditional updates and increments are atomic and leave no trace when they fail');

  // ========================================
  // 29. UPSERT
  // ========================================
  logSection('29. Testing Upsert');

  const upsertHooks: string[] = [];
  const upsertProbe = new KeyedNoteDomain<TenantVars>({
    beforeCreate: async (rawInput) => {
      upsertHooks.push('beforeCreate');
      // Wide enough for two concurrent upserts to both miss the row (29.6)
      if ((rawInput as Record<string, unknown>).body === 'race') {
        await sleep(150);
      }
      return rawInput as Record<string, unknown>;
    },
    afterCreate: (result) => {
      upsertHooks.push(`afterCreate:${result.slug}`);
      return Promise.resolve();
    },
    beforeUpdate: (_id, rawInput) => {
      upsertHooks.push('beforeUpdate');
      return Promise.resolve(rawInput as Record<string, unknown>);
    },
    // The tenant filter of a read: a row of another tenant is not there
    postFindById: (_id, result, _tx, context) => {
      upsertHooks.push('postFindById');
      return Promise.resolve(result && context?.tenant && result.tenant !== context.tenant ? null : result);
    },
  });
  const bySlug = { conflictTarget: ['slug'] as const };
  const upsertSlug = nextSlug('upsert');

  logStep('29.1 A new row is created through the create hooks');
  upsertHooks.length = 0;
  const created = await withTransaction((tx) =>
    upsertProbe.upsert({ slug: upsertSlug, tenant: 'a', body: 'first' }, tx, { ...bySlug, onConflict: 'update' })
  );
  assertEquals(created.outcome, 'created');
  assert(upsertHooks.includes('beforeCreate') && !upsertHooks.includes('beforeUpdate'), 'only create hooks ran');
  // Its afterCreate starts after COMMIT, not awaited: let it land before the list is reset for 29.2
  await waitUntil(() => upsertHooks.includes(`afterCreate:${upsertSlug}`), 'afterCreate of 29.1');

  logStep("29.2 An existing row with 'update' goes through the update hooks");
  upsertHooks.length = 0;
  const updated = await withTransaction((tx) =>
    upsertProbe.upsert({ slug: upsertSlug, tenant: 'a', body: 'second' }, tx, { ...bySlug, onConflict: 'update' })
  );
  assertEquals([updated.outcome, updated.row.body], ['updated', 'second']);
  assertEquals(upsertHooks, ['beforeUpdate'], 'only update hooks ran');

  logStep("29.3 An existing row with 'nothing' is read through findById, unchanged");
  upsertHooks.length = 0;
  const unchanged = await withTransaction((tx) =>
    upsertProbe.upsert({ slug: upsertSlug, tenant: 'a', body: 'third' }, tx, { ...bySlug, onConflict: 'nothing' }, {
      tenant: 'a',
    })
  );
  assertEquals([unchanged.outcome, unchanged.row.body], ['unchanged', 'second']);
  assertEquals(upsertHooks, ['postFindById'], 'the read hooks ran, no write hook');

  logStep("29.4 'nothing' on a row a read hook hides (another tenant): NotFoundException");
  const hidden = await withTransaction((tx) =>
    upsertProbe.upsert({ slug: upsertSlug, tenant: 'b' }, tx, { ...bySlug, onConflict: 'nothing' }, { tenant: 'b' })
  ).catch((error: unknown) => error);
  assert(hidden instanceof NotFoundException, 'a row the caller may not see is not returned');

  logStep('29.5 A composite unique target');
  const titled = { tenant: `${notePrefix}-t`, title: 'composite' };
  const byTitle = { conflictTarget: ['tenant', 'title'] as const, onConflict: 'update' as const };
  const firstTitled = await withTransaction((tx) =>
    upsertProbe.upsert({ ...titled, slug: nextSlug('titled'), body: 'one' }, tx, byTitle)
  );
  const secondTitled = await withTransaction((tx) =>
    upsertProbe.upsert({ ...titled, slug: nextSlug('titled'), body: 'two' }, tx, byTitle)
  );
  assertEquals([firstTitled.outcome, secondTitled.outcome], ['created', 'updated']);
  assertEquals(secondTitled.row.slug, firstTitled.row.slug, 'the second upsert updated the first row');

  logStep("29.6 Two concurrent upserts of one key: one creates, the other updates, the loser's after* is dropped");
  upsertHooks.length = 0;
  const raceSlug = nextSlug('race');
  const outcomes = await Promise.all(
    [1, 2].map(() =>
      withTransaction((tx) =>
        upsertProbe.upsert({ slug: raceSlug, tenant: 'a', body: 'race' }, tx, { ...bySlug, onConflict: 'update' })
      )
    ),
  );
  assertEquals(outcomes.map((result) => result.outcome).toSorted(), ['created', 'updated']);
  await sleep(300);
  assertEquals(upsertHooks.filter((hook) => hook === `afterCreate:${raceSlug}`).length, 1, 'one afterCreate');

  logStep('29.7 A soft-deleted row holding the key: the unique violation propagates after one retry');
  const softDeleted = await POST('/api/softdeletetestentity', {
    code: `UPS-${crypto.randomUUID().slice(0, 8)}`,
    name: 'upsert probe',
  }) as { id: string; code: string };
  await DELETE(`/api/softdeletetestentity/${softDeleted.id}`);
  const loop = await withTransaction((tx) =>
    new SoftDeleteTestEntityDomain().upsert({ id: softDeleted.id, code: softDeleted.code, name: 'again' }, tx, {
      conflictTarget: ['id'],
      onConflict: 'update',
    })
  ).catch((error: unknown) => error);
  assertEquals(sqlStateOf(loop), '23505', 'a unique violation, not an endless loop');
  logSuccess('✓ Upsert takes the create or the update path with all its hooks');

  // ========================================
  // 30. CREATEMANY AND KEEPTIMESTAMPS
  // ========================================
  logSection('30. Testing createMany and keepTimestamps');

  logStep('30.1 Every pre* runs before the insert, post* after it, results in input order');
  const batchHooks: string[] = [];
  const batchProbe = new KeyedNoteDomain({
    preCreate: (input) => {
      batchHooks.push(`pre:${input.slug}`);
      return Promise.resolve(input);
    },
    postCreate: (_input, result) => {
      batchHooks.push(`post:${result.slug}`);
      return Promise.resolve(result);
    },
  });
  const batchSlugs = [nextSlug('batch'), nextSlug('batch'), nextSlug('batch')];
  const batch = await withTransaction((tx) =>
    batchProbe.createMany(batchSlugs.map((slug) => ({ slug, tenant: 'a' })), tx)
  );
  assertEquals(batch.map((row) => row.slug), batchSlugs, 'results in input order');
  assertEquals(batchHooks, [...batchSlugs.map((slug) => `pre:${slug}`), ...batchSlugs.map((slug) => `post:${slug}`)]);

  logStep('30.2 An empty array returns [] without SQL');
  assertEquals(await withTransaction((tx) => batchProbe.createMany([], tx)), []);

  // advanced_demo has 15 columns: 65 535 / 15 = 4 369 rows per INSERT
  const chunkRows = 4_370;
  const demoName = `createMany-${crypto.randomUUID().slice(0, 8)}`;
  const demoRow = (index: number): NewAdvancedDemo => ({
    name: demoName,
    optionalField1: `row ${index}`,
    optionalField2: index,
  });

  logStep('30.3 More rows than one INSERT holds');
  const many = await withTransaction((tx) =>
    advanceddemoDomain.createMany(Array.from({ length: chunkRows }, (_, index) => demoRow(index)), tx)
  );
  assertEquals(many.length, chunkRows);
  assertEquals(many.map((row) => row.optionalField2), Array.from({ length: chunkRows }, (_, index) => index));
  await rawSql`DELETE FROM analytics.advanced_demo WHERE name = ${demoName}`;

  logStep('30.4 A failure in the second INSERT: the caller catches and commits, no row and no after* is left');
  let demoAfterCreates = 0;
  const demoProbe = new AdvancedDemoDomain({
    afterCreate: () => {
      demoAfterCreates++;
      return Promise.resolve();
    },
  });
  await withTransaction(async (tx) => {
    // The last row sets all three optional fields: the check constraint wants exactly two
    const rows = Array.from({ length: chunkRows }, (_, index) => demoRow(index));
    rows[chunkRows - 1] = { ...demoRow(chunkRows - 1), optionalField3: true };
    const failed = await demoProbe.createMany(rows, tx).catch((error: unknown) => error);
    assertEquals(sqlStateOf(failed), '23514', 'the check constraint fails the second INSERT');
  });
  const leftover = await rawSql`SELECT count(*)::int AS count FROM analytics.advanced_demo WHERE name = ${demoName}`;
  assertEquals(leftover[0].count, 0, 'the first INSERT was rolled back with the savepoint');
  await sleep(200);
  assertEquals(demoAfterCreates, 0, 'no after* hook ran');

  logStep('30.5 keepTimestamps writes a given createdAt with trusted, and is ignored without it');
  const backdated = Date.UTC(2026, 10, 1, 3, 0, 0);
  const [keptSlug, ignoredSlug] = [nextSlug('backdated'), nextSlug('backdated')];
  const [kept] = await withTransaction((tx) =>
    keyednoteDomain.createMany([{ slug: keptSlug, tenant: 'a', createdAt: backdated }], tx, {
      trusted: true,
      keepTimestamps: true,
    })
  );
  const ignored = await withTransaction((tx) =>
    keyednoteDomain.create({ slug: ignoredSlug, tenant: 'a', createdAt: backdated }, tx, { keepTimestamps: true })
  );
  assertEquals(kept.createdAt, backdated, 'trusted + keepTimestamps writes createdAt');
  assert(ignored.createdAt !== backdated, 'without trusted the default wins');
  logSuccess('✓ createMany keeps the per-row hooks, the input order and its all-or-nothing savepoint');

  // ========================================
  // 31. DELETEMANY
  // ========================================
  logSection('31. Testing deleteMany');

  const deleteHooks: string[] = [];
  const deleteProbe = new KeyedNoteDomain<TenantVars>({
    // The tenant filter of a read: the selection only has the caller's rows
    beforeFindMany: (options, context) =>
      Promise.resolve(
        context?.tenant
          ? { ...options, where: and(options.where as SQL | undefined, eq(keyednoteTable.tenant, context.tenant)) }
          : options,
      ),
    beforeDelete: (id) => {
      deleteHooks.push(id);
      if (id.endsWith('-refuse')) {
        return Promise.reject(new Error(`refusing to delete ${id}`));
      }
      return Promise.resolve();
    },
  });
  // A group is marked by body: (tenant, title) is unique, so title cannot be shared within a group
  const group = (name: string): string => `${notePrefix}-group-${name}`;
  const createGroup = (name: string, slugs: string[], tenant = 'a'): Promise<KeyedNote[]> =>
    withTransaction((tx) => keyednoteDomain.createMany(slugs.map((slug) => ({ slug, tenant, body: name })), tx));
  const inGroup = (name: string) => ({ field: 'body', op: 'eq', value: name } as const);
  const countGroup = async (name: string): Promise<number> =>
    (await keyednoteDomain.findMany(undefined, { where: inGroup(name) })).total;

  logStep('31.1 Every matching row is deleted through the per-row hooks');
  await createGroup(group('one'), [1, 2, 3].map(() => nextSlug('one')));
  deleteHooks.length = 0;
  const deletedRows = await withTransaction((tx) => deleteProbe.deleteMany(inGroup(group('one')), tx));
  assertEquals(deletedRows.length, 3);
  assertEquals(deleteHooks.length, 3, 'beforeDelete ran per row');
  assertEquals(await countGroup(group('one')), 0);

  logStep('31.2 A beforeDelete throw on row 3: the caller catches and commits, nothing is deleted');
  const refused = [nextSlug('two'), nextSlug('two'), `${nextSlug('two')}-refuse`, nextSlug('two')];
  await createGroup(group('two'), refused);
  await withTransaction(async (tx) => {
    const failed = await deleteProbe.deleteMany(inGroup(group('two')), tx).catch((error: unknown) => error);
    assert(failed instanceof Error && failed.message.startsWith('refusing'), 'the hook error surfaces');
  });
  assertEquals(await countGroup(group('two')), 4, 'the rows deleted before the throw are back');

  logStep('31.3 An empty match returns []');
  assertEquals(await withTransaction((tx) => deleteProbe.deleteMany(inGroup(group('none')), tx)), []);

  logStep('31.4 A row a read hook hides (another tenant) is neither selected nor deleted');
  await createGroup(group('tenants'), [nextSlug('tenant-a')], 'a');
  await createGroup(group('tenants'), [nextSlug('tenant-b')], 'b');
  const tenantA = await withTransaction((tx) =>
    deleteProbe.deleteMany(inGroup(group('tenants')), tx, undefined, { tenant: 'a' })
  );
  assertEquals(tenantA.map((row) => row.tenant), ['a']);
  assertEquals(await countGroup(group('tenants')), 1, "tenant b's row is still there");

  logStep('31.5 More matching rows than any page: all of them are deleted');
  await createGroup(group('large'), Array.from({ length: 25 }, () => nextSlug('large')));
  const large = await withTransaction((tx) => deleteProbe.deleteMany(inGroup(group('large')), tx));
  assertEquals(large.length, 25);
  assertEquals(await countGroup(group('large')), 0);

  logStep('31.6 A find hook that paginates the selection is refused');
  const paginating = new KeyedNoteDomain({
    beforeFindMany: (options) => Promise.resolve({ ...options, limit: 1 }),
  });
  const paginated = await withTransaction((tx) => paginating.deleteMany(inGroup(group('two')), tx)).catch(
    (error: unknown) => error,
  );
  assert(paginated instanceof DomainException, 'a partial selection is an error, not a partial delete');
  assertEquals(await countGroup(group('two')), 4);

  await rawSql`DELETE FROM keyed_note WHERE slug LIKE ${notePrefix + '%'} OR tenant LIKE ${notePrefix + '%'}`;
  logSuccess('✓ deleteMany deletes the whole scoped selection through the per-row hooks, or nothing');

  // ========================================
  // 32. MANY-TO-MANY WRITES: HOOKS AND ROW VISIBILITY
  // ========================================
  logSection('32. Testing Many-to-Many Writes (hooks on replace, row visibility)');

  // A replace used to delete every link without a remove hook, and no relation write checked that the caller
  // can see the rows. Every case runs; the failures are reported together at the end of the section.
  const junctionFailures: string[] = [];
  const junctionCase = async (name: string, run: () => Promise<void>): Promise<void> => {
    logStep(name);
    try {
      await run();
    } catch (error) {
      junctionFailures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      hiddenIds.clear();
      junctionProbe.refusedTagIds.clear();
      junctionProbe.addDelayMs = 0;
    }
  };
  const junctionLabel = `junction-${crypto.randomUUID().slice(0, 8)}`;
  const createTags = async (count: number): Promise<string[]> => {
    const tags: string[] = [];
    for (let index = 0; index < count; index++) {
      tags.push((await POST<{ id: string }>('/api/softdeletetag', { label: junctionLabel })).id);
    }
    return tags;
  };
  // Links are written and read with SQL, so neither depends on the code under test
  const createLinkedParent = async (tagIds: string[]): Promise<string> => {
    const parent = await POST<{ id: string }>('/api/softdeleteparent', { name: junctionLabel });
    for (const tagId of tagIds) {
      await rawSql`
        INSERT INTO soft_delete_parent_soft_delete_tag (soft_delete_parent_id, soft_delete_tag_id)
        VALUES (${parent.id}, ${tagId})
      `;
    }
    return parent.id;
  };
  const linkedTags = async (parent: string): Promise<string[]> => {
    const links = await rawSql`
      SELECT soft_delete_tag_id AS id FROM soft_delete_parent_soft_delete_tag WHERE soft_delete_parent_id = ${parent}
    `;
    return links.map((link) => String(link.id)).toSorted();
  };
  // The junction hooks that ran for one parent, as 'stage:tag id'
  const tagHooks = (parent: string): string[] =>
    hookCalls
      .filter((call) => call.hook.startsWith('tagList.') && call.context?.softDeleteParentId === parent)
      .map((call) => `${call.hook.slice('tagList.'.length)}:${call.context?.softDeleteTagId}`);

  await junctionCase('32.1 Replacing with [] runs the remove hooks: one that throws keeps every link', async () => {
    const [a, b] = await createTags(2);
    const parent = await createLinkedParent([a, b]);
    junctionProbe.refusedTagIds.add(a).add(b);
    const refused = await REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, { ids: [] });
    assertEquals(refused.status, 403, 'the refusal of preRemoveJunction surfaces');
    assertEquals(await linkedTags(parent), [a, b].toSorted(), 'both links are intact');
  });

  await junctionCase('32.2 Replacing {A, B} with {B, C} removes A, adds C and leaves B alone', async () => {
    const [a, b, c] = await createTags(3);
    const parent = await createLinkedParent([a, b]);
    const replaced = await REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, { ids: [b, c] });
    assertEquals(replaced.status, 200);
    assertEquals(await linkedTags(parent), [b, c].toSorted());
    await waitUntil(() => tagHooks(parent).includes(`afterAdd:${c}`), 'afterAddJunction of C');
    assertEquals(tagHooks(parent), [
      `beforeRemove:${a}`,
      `preRemove:${a}`,
      `postRemove:${a}`,
      `beforeAdd:${c}`,
      `preAdd:${c}`,
      `postAdd:${c}`,
      // After COMMIT, in scheduling order
      `afterRemove:${a}`,
      `afterAdd:${c}`,
    ]);
  });

  await junctionCase('32.3 A replace whose last add hook throws keeps the original links', async () => {
    const [a, b, c] = await createTags(3);
    const parent = await createLinkedParent([a]);
    junctionProbe.refusedTagIds.add(c);
    const refused = await REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, { ids: [b, c] });
    assertEquals(refused.status, 403);
    assertEquals(await linkedTags(parent), [a]);
    await sleep(200);
    assertEquals(tagHooks(parent).filter((hook) => hook.startsWith('after')), [], 'no after* hook ran');
  });

  await junctionCase('32.4 Every write on a source the caller cannot see answers 404 and changes nothing', async () => {
    const [a, b] = await createTags(2);
    const parent = await createLinkedParent([a]);
    hiddenIds.add(parent);
    const writes: Array<[string, string, unknown]> = [
      ['POST', 'tag', { id: b }],
      ['POST', 'tagList', { ids: [b] }],
      ['POST', 'tagList', { ids: [] }],
      ['DELETE', 'tag', { id: a }],
      ['DELETE', 'tagList', { ids: [a] }],
      ['DELETE', 'tagList', { ids: [] }],
      ['PUT', 'tagList', { ids: [b] }],
      ['PUT', 'tagList', { ids: [] }],
    ];
    const answers: string[] = [];
    for (const [method, path, body] of writes) {
      const { status } = await REQUEST(method, `/api/softdeleteparent/${parent}/${path}`, body);
      answers.push(`${method} ${path} ${JSON.stringify(body)}: ${status}`);
    }
    assertEquals(answers, writes.map(([method, path, body]) => `${method} ${path} ${JSON.stringify(body)}: 404`));
    assertEquals(await linkedTags(parent), [a]);
    assertEquals(tagHooks(parent), [], 'no junction hook ran');
  });

  await junctionCase('32.5 Adding a target that is hidden or missing answers 404 and changes nothing', async () => {
    const [a, b, hidden] = await createTags(3);
    const parent = await createLinkedParent([a]);
    hiddenIds.add(hidden);
    const answers: number[] = [];
    for (const target of [hidden, crypto.randomUUID()]) {
      answers.push((await REQUEST('POST', `/api/softdeleteparent/${parent}/tag`, { id: target })).status);
      answers.push((await REQUEST('POST', `/api/softdeleteparent/${parent}/tagList`, { ids: [b, target] })).status);
      answers.push((await REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, { ids: [b, target] })).status);
    }
    assertEquals(answers, [404, 404, 404, 404, 404, 404]);
    assertEquals(await linkedTags(parent), [a]);
  });

  await junctionCase('32.6 A link to a hidden or a soft-deleted target can still be removed', async () => {
    const [hidden, deleted, both] = await createTags(3);
    const parent = await createLinkedParent([hidden, deleted, both]);
    await DELETE(`/api/softdeletetag/${deleted}`);
    await DELETE(`/api/softdeletetag/${both}`);
    hiddenIds.add(hidden).add(both);
    const one = await REQUEST('DELETE', `/api/softdeleteparent/${parent}/tag`, { id: hidden });
    const several = await REQUEST('DELETE', `/api/softdeleteparent/${parent}/tagList`, { ids: [deleted] });
    assertEquals([one.status, several.status], [200, 200]);
    assertEquals(await linkedTags(parent), [both]);
    const replaced = await REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, { ids: [] });
    assertEquals(replaced.status, 200);
    assertEquals(await linkedTags(parent), []);
  });

  await junctionCase('32.7 A replace may keep a link to a target that is hidden by now', async () => {
    const [a, hidden, b] = await createTags(3);
    const parent = await createLinkedParent([a, hidden]);
    hiddenIds.add(hidden);
    const replaced = await REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, { ids: [a, hidden, b] });
    assertEquals(replaced.status, 200);
    assertEquals(await linkedTags(parent), [a, hidden, b].toSorted());
    await waitUntil(() => tagHooks(parent).includes(`afterAdd:${b}`), 'afterAddJunction of B');
    assertEquals(tagHooks(parent), [`beforeAdd:${b}`, `preAdd:${b}`, `postAdd:${b}`, `afterAdd:${b}`]);
  });

  await junctionCase('32.8 Duplicate ids in a replace make one link', async () => {
    const [a] = await createTags(1);
    const parent = await createLinkedParent([]);
    const replaced = await REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, { ids: [a, a] });
    assertEquals(replaced.status, 200);
    assertEquals(await linkedTags(parent), [a]);
  });

  await junctionCase('32.9 An upper-case UUID is the same id', async () => {
    const [a, b] = await createTags(2);
    const parent = await createLinkedParent([a]);
    const unchanged = await REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, { ids: [a.toUpperCase()] });
    assertEquals(unchanged.status, 200);
    assertEquals(tagHooks(parent), [], 'the link is kept: no hook runs');
    const added = await REQUEST('POST', `/api/softdeleteparent/${parent}/tag`, { id: b.toUpperCase() });
    assertEquals(added.status, 201);
    assertEquals(await linkedTags(parent), [a, b].toSorted());
  });

  await junctionCase('32.10 A replace without an ids array is a 400, not an empty list', async () => {
    const [a] = await createTags(1);
    const parent = await createLinkedParent([a]);
    const answers: number[] = [];
    for (const body of [{}, { id: [a] }, { ids: null }, { ids: a }]) {
      answers.push((await REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, body)).status);
    }
    assertEquals(answers, [400, 400, 400, 400]);
    assertEquals(await linkedTags(parent), [a]);
  });

  await junctionCase('32.11 More targets than a default page can be added at once', async () => {
    const tags = await createTags(25);
    const parent = await createLinkedParent([]);
    const added = await REQUEST('POST', `/api/softdeleteparent/${parent}/tagList`, { ids: tags });
    assertEquals(added.status, 201);
    assertEquals(await linkedTags(parent), tags.toSorted());
  });

  await junctionCase('32.12 Two concurrent replaces end with the list of one of them', async () => {
    const [a, b, c] = await createTags(3);
    const parent = await createLinkedParent([a]);
    // Long enough for both to have started before the first one commits
    junctionProbe.addDelayMs = 200;
    const replaced = await Promise.all(
      [b, c].map((tag) => REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, { ids: [tag] })),
    );
    assertEquals(replaced.map((response) => response.status), [200, 200]);
    const left = await linkedTags(parent);
    assert(left.length === 1 && [b, c].includes(left[0]), `one of the two lists wins, got ${left.length} links`);
  });

  await junctionCase('32.13 The before* junction hooks read through meta.tx', async () => {
    const seen: Record<string, number> = {};
    const countParent = async (ids: Record<string, string>, tx: DbTransaction, hook: string): Promise<void> => {
      const rows = await tx.select().from(softdeleteparentTable)
        .where(eq(softdeleteparentTable.id, ids.softDeleteParentId));
      seen[hook] = rows.length;
    };
    const metaProbe = new SoftDeleteParentDomain({}, {
      beforeAddJunction: async (ids, _rawInput, _context, meta) => {
        await countParent(ids, meta.tx, 'beforeAddJunction');
        return ids;
      },
      beforeRemoveJunction: async (ids, _rawInput, _context, meta) => {
        await countParent(ids, meta.tx, 'beforeRemoveJunction');
        return ids;
      },
    });
    await withTransaction(async (tx) => {
      const parent = await softdeleteparentDomain.create({ name: junctionLabel }, tx);
      const tag = await softdeletetagDomain.create({ label: junctionLabel }, tx);
      await metaProbe.addTag(parent.id, tag.id, {}, tx);
      await metaProbe.removeTag(parent.id, tag.id, {}, tx);
    });
    assertEquals(seen, { beforeAddJunction: 1, beforeRemoveJunction: 1 }, 'the uncommitted parent is visible');
  });

  await junctionCase('32.14 The OpenAPI document describes the relation endpoints that exist', async () => {
    const spec = await (await fetch(`${BASE_URL}/docs/openapi.json`)).json() as {
      paths: Record<string, Record<string, unknown>>;
    };
    const relationPaths = (model: string): string[] =>
      Object.keys(spec.paths).filter((path) => path.includes(`/${model}/{id}/`))
        .map((path) => path.slice(path.indexOf('{id}/') + '{id}/'.length)).toSorted();
    assertEquals(relationPaths('employee'), ['mentee', 'menteeList', 'mentor', 'mentorList', 'skill', 'skillList']);
    assertEquals(relationPaths('softdeleteparent'), ['tag', 'tagList']);
    assertEquals(relationPaths('department'), [], 'a oneToMany relation has no endpoint');
  });

  await junctionCase('32.15 The hooks get the ids as the database spells them, however they were sent', async () => {
    const [a, b] = await createTags(2);
    const parent = await createLinkedParent([a]);
    junctionProbe.refusedTagIds.add(a).add(b);
    // PostgreSQL (the URN: CockroachDB) reads all of these as the same UUID, a hook that compares does not
    const spellings = (id: string): string[] => [id.toUpperCase(), id.replaceAll('-', ''), `{${id}}`, `urn:uuid:${id}`];
    const answers: number[] = [];
    for (const [index, source] of spellings(parent).entries()) {
      const path = `/api/softdeleteparent/${encodeURIComponent(source)}`;
      const [added, removed] = [spellings(b)[index], spellings(a)[index]];
      answers.push((await REQUEST('POST', `${path}/tag`, { id: added })).status);
      answers.push((await REQUEST('POST', `${path}/tagList`, { ids: [added] })).status);
      answers.push((await REQUEST('DELETE', `${path}/tag`, { id: removed })).status);
      answers.push((await REQUEST('DELETE', `${path}/tagList`, { ids: [removed] })).status);
      answers.push((await REQUEST('PUT', `${path}/tagList`, { ids: [added] })).status);
    }
    assertEquals(answers, answers.map(() => 403), 'every spelling is refused');
    assertEquals(await linkedTags(parent), [a]);
    assertEquals(tagHooks(parent).length, answers.length * 2, 'the source id is spelled the same way too');
  });

  await junctionCase('32.16 Ids that are not strings are a 400', async () => {
    const [a, b] = await createTags(2);
    const parent = await createLinkedParent([a]);
    const answers: number[] = [];
    for (const body of [{}, { id: null }, { id: 5 }, { id: [b] }, { id: { b } }]) {
      answers.push((await REQUEST('POST', `/api/softdeleteparent/${parent}/tag`, body)).status);
      answers.push((await REQUEST('DELETE', `/api/softdeleteparent/${parent}/tag`, body)).status);
    }
    for (const body of [{ ids: b }, { ids: [5] }, { ids: [[b]] }, { ids: [null] }]) {
      for (const method of ['POST', 'DELETE', 'PUT']) {
        answers.push((await REQUEST(method, `/api/softdeleteparent/${parent}/tagList`, body)).status);
      }
    }
    assertEquals(answers, answers.map(() => 400));
    assertEquals(await linkedTags(parent), [a]);
  });

  await junctionCase('32.17 An id that is no key of its type is refused before any hook runs', async () => {
    const [a] = await createTags(1);
    const parent = await createLinkedParent([a]);
    const answers: number[] = [];
    for (const id of ['', 'not-a-uuid', ` ${a}`, `${a}0`]) {
      for (const method of ['POST', 'DELETE']) {
        answers.push((await REQUEST(method, `/api/softdeleteparent/${parent}/tag`, { id })).status);
      }
      for (const method of ['POST', 'DELETE', 'PUT']) {
        answers.push((await REQUEST(method, `/api/softdeleteparent/${parent}/tagList`, { ids: [id] })).status);
      }
    }
    answers.push((await REQUEST('PUT', '/api/softdeleteparent/not-a-uuid/tagList', { ids: [] })).status);
    assertEquals(answers, answers.map(() => 400));
    assertEquals(await linkedTags(parent), [a]);
    assertEquals(tagHooks(parent), []);

    // Integer keys have several spellings as well; a text key has one
    assertEquals(['5', '05', '-0'].map((id) => canonicalId(id, keyednoteTable.views)), ['5', '5', '0']);
    for (const id of ['', '+5', ' 5', '0x5', '5_0', '5.0']) {
      assertThrows(() => canonicalId(id, keyednoteTable.views), InvalidIdException);
    }
    assertEquals(canonicalId('My-Slug', keyednoteTable.slug), 'My-Slug');
  });

  await junctionCase('32.18 A source hidden while a replace waits for its lock stays unchanged', async () => {
    const [a, b] = await createTags(2);
    const parent = await createLinkedParent([a]);
    const waiting = await withTransaction(async (tx) => {
      // Holds the row lock the replace needs, and hides the row before letting go of it
      await softdeleteparentDomain.update(parent, { name: junctionLabel }, tx);
      const replace = REQUEST('PUT', `/api/softdeleteparent/${parent}/tagList`, { ids: [b] });
      await sleep(300);
      hiddenIds.add(parent);
      return { replace };
    });
    assertEquals((await waiting.replace).status, 404, 'the check sees the row as it is under the lock');
    assertEquals(await linkedTags(parent), [a]);
  });

  await rawSql`
    DELETE FROM soft_delete_parent_soft_delete_tag WHERE soft_delete_parent_id IN
      (SELECT id FROM soft_delete_parent WHERE name = ${junctionLabel})
  `;
  await rawSql`DELETE FROM soft_delete_parent WHERE name = ${junctionLabel}`;
  await rawSql`DELETE FROM soft_delete_tag WHERE label = ${junctionLabel}`;
  assertEquals(junctionFailures, [], 'failed cases of section 32');
  logSuccess('✓ Relation writes run their hooks and stay within the rows the caller can see');

  // ========================================
  // 33. LIST PARAMETERS
  // ========================================
  logSection('33. Testing the Parameters of a List Request');

  // Ordering by a hidden field used to work, though filtering on it is refused: the order gives its values away
  logStep('33.1 orderBy takes the fields a filter takes');
  const orderAnswers: number[] = [];
  for (const field of ['hiddenField', 'createOnlyField', 'nope', 'getSQL']) {
    orderAnswers.push((await REQUEST('GET', `/api/exposuretestentity?orderBy=${field}`)).status);
  }
  assertEquals(orderAnswers, [400, 400, 400, 400]);
  assertEquals((await REQUEST('GET', '/api/exposuretestentity?orderBy=normalField&orderDirection=desc')).status, 200);

  // A limit of 0, or one that is no number, used to switch the page size off, and a large one had no bound
  logStep('33.2 limit is a whole number from 1 to 1000, offset one from 0');
  const pageAnswers: number[] = [];
  const invalidPages = [
    'limit=0',
    'limit=abc',
    'limit=',
    'limit=-1',
    'limit=1.5',
    'limit=1e3',
    'limit=1001',
    'offset=-1',
    'offset=x',
  ];
  for (const query of invalidPages) {
    pageAnswers.push((await REQUEST('GET', `/api/skill?${query}`)).status);
  }
  assertEquals(pageAnswers, invalidPages.map(() => 400));
  assertEquals((await GET<{ data: unknown[] }>('/api/skill?limit=1&offset=0')).data.length, 1);
  assertEquals((await REQUEST('GET', '/api/skill?limit=1000')).status, 200);
  logSuccess('✓ A list request cannot order by a hidden field or ask for every row by mistake');

  // ========================================
  // 34. ONE SPELLING OF AN ID
  // ========================================
  logSection('34. Testing the Id the Find, Update and Delete Hooks Get');

  const spellingLabel = `spelling-${crypto.randomUUID().slice(0, 8)}`;
  const createSpelled = (): Promise<{ id: string }> =>
    withTransaction((tx) => softdeleteparentDomain.create({ name: spellingLabel }, tx));
  const spellingsOf = (id: string): string[] => [
    id.toUpperCase(),
    id.replaceAll('-', ''),
    `{${id}}`,
    `urn:uuid:${id}`,
  ];

  // The database reads every spelling as the same row, so a hook that compares ids has to recognize it too
  logStep('34.1 Every id hook gets the id as the database spells it, however it was sent');
  const spelled = await createSpelled();
  const seenIds: string[] = [];
  const see = (id: string): Promise<{ id: string }> => {
    seenIds.push(id);
    return Promise.resolve({ id });
  };
  const seeingDomain = new SoftDeleteParentDomain({
    beforeFindById: async (id) => (await see(id)).id,
    preFindById: see,
    postFindById: async (id, result) => {
      await see(id);
      return result;
    },
    beforeUpdate: async (id, rawInput) => {
      await see(id);
      return rawInput as Record<string, unknown>;
    },
    preUpdate: async (id, input) => {
      await see(id);
      return input;
    },
    postUpdate: async (id, _input, result) => {
      await see(id);
      return result;
    },
    beforeDelete: async (id) => {
      await see(id);
    },
    preDelete: see,
    postDelete: async (id, result) => {
      await see(id);
      return result;
    },
  });
  for (const spelling of spellingsOf(spelled.id)) {
    assertEquals((await seeingDomain.findById(spelling))?.id, spelled.id);
    await withTransaction((tx) => seeingDomain.update(spelling, { name: spellingLabel }, tx));
    // Rolled back, so the next spelling finds the row again
    await assertRejects(
      () =>
        withTransaction(async (tx) => {
          await seeingDomain.delete(spelling, tx);
          throw new Error('roll back');
        }),
      Error,
      'roll back',
    );
  }
  assertEquals(seenIds.length, 4 * 9);
  assertEquals([...new Set(seenIds)], [spelled.id]);

  logStep('34.2 A hook that returns an id may still resolve an alias; update has no such hook');
  const aliasDomain = new SoftDeleteParentDomain({
    beforeFindById: (id) => Promise.resolve(id === 'me' ? spelled.id.toUpperCase() : id),
    preDelete: (id) => Promise.resolve({ id: id === 'me' ? spelled.id : id }),
  });
  assertEquals((await aliasDomain.findById('me'))?.id, spelled.id);
  await assertRejects(() => aliasDomain.findById('you'), InvalidIdException);
  await assertRejects(
    () => withTransaction((tx) => aliasDomain.update('me', { name: 'x' }, tx)),
    InvalidIdException,
  );
  await assertRejects(() => withTransaction((tx) => aliasDomain.delete('you', tx)), InvalidIdException);
  await withTransaction((tx) => aliasDomain.delete('me', tx));
  assertEquals(await softdeleteparentDomain.findById(spelled.id), null);

  logStep('34.3 REST accepts the spellings and answers 400 for an id that is none');
  const overRest = await createSpelled();
  for (const spelling of spellingsOf(overRest.id)) {
    const path = `/api/softdeleteparent/${encodeURIComponent(spelling)}`;
    assertEquals((await REQUEST('GET', path)).status, 200, spelling);
    assertEquals((await REQUEST('GET', `${path}/tagList`)).status, 200, spelling);
    assertEquals((await REQUEST('PUT', path, { name: spellingLabel })).status, 200, spelling);
  }
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const body = method === 'PUT' ? { name: spellingLabel } : undefined;
    assertEquals((await REQUEST(method, '/api/softdeleteparent/not-a-uuid', body)).status, 400, method);
  }
  assertEquals((await REQUEST('DELETE', `/api/softdeleteparent/${overRest.id.toUpperCase()}`)).status, 200);
  assertEquals((await REQUEST('GET', `/api/softdeleteparent/${overRest.id}`)).status, 404);

  await rawSql`DELETE FROM soft_delete_parent WHERE name = ${spellingLabel}`;
  logSuccess('✓ Hooks and SQL work with one spelling of an id');

  // ========================================
  // 35. DAY FIELDS
  // ========================================
  logSection('35. Testing Day Fields');

  interface DayDemo {
    id: string;
    dayField: number | null;
    dayListField: number[] | null;
  }
  const day = Date.UTC(2026, 11, 23);
  const nextDay = Date.UTC(2026, 11, 24);
  const noon = day + 12 * 60 * 60 * 1000;
  const dayDemoIds: string[] = [];
  const createDayDemo = async (input: Partial<DayDemo>): Promise<DayDemo> => {
    const created = await POST<DayDemo>('/api/datatypedemo', input);
    dayDemoIds.push(created.id);
    return created;
  };

  logStep('35.1 A day is UTC midnight in epoch milliseconds, also before 1970; it may be null');
  const dayDemo = await createDayDemo({ dayField: day, dayListField: [day, nextDay] });
  assertEquals([dayDemo.dayField, dayDemo.dayListField], [day, [day, nextDay]]);
  assertEquals((await createDayDemo({ dayField: Date.UTC(1956, 9, 23) })).dayField, Date.UTC(1956, 9, 23));
  assertEquals((await createDayDemo({})).dayField, null);

  logStep('35.2 Any other moment is a 400, on create, on update and inside a list');
  const dayAnswers: number[] = [];
  for (const input of [{ dayField: noon }, { dayField: day + 1 }, { dayListField: [day, noon] }]) {
    dayAnswers.push((await REQUEST('POST', '/api/datatypedemo', input)).status);
    dayAnswers.push((await REQUEST('PUT', `/api/datatypedemo/${dayDemo.id}`, input)).status);
  }
  assertEquals(dayAnswers, dayAnswers.map(() => 400));
  assertEquals((await GET<DayDemo>(`/api/datatypedemo/${dayDemo.id}`)).dayField, day);
  assertEquals((await PUT<DayDemo>(`/api/datatypedemo/${dayDemo.id}`, { dayField: nextDay })).dayField, nextDay);

  logStep('35.3 A before* hook can turn a moment into its day; a trusted write is checked as well');
  const roundingDomain = new DataTypeDemoDomain({
    beforeCreate: (rawInput) => {
      const input = rawInput as Record<string, unknown>;
      return Promise.resolve({ ...input, dayField: Math.floor(Number(input.dayField) / 86_400_000) * 86_400_000 });
    },
  });
  const rounded = await withTransaction((tx) => roundingDomain.create({ dayField: noon }, tx));
  dayDemoIds.push(rounded.id);
  assertEquals(rounded.dayField, day);
  await assertRejects(() =>
    withTransaction((tx) => datatypedemoDomain.create({ dayField: noon }, tx, { trusted: true }))
  );

  logStep('35.4 Day fields filter and order like dates');
  const byDay = await GET<{ data: DayDemo[] }>(
    `/api/datatypedemo?orderBy=dayField&where=${encodeFilter({ field: 'dayField', op: 'gte', value: day })}`,
  );
  assertEquals(byDay.data.map((row) => row.dayField), [day, nextDay]);

  for (const id of dayDemoIds) {
    await DELETE(`/api/datatypedemo/${id}`);
  }
  logSuccess('✓ Day fields hold days only');

  // ========================================
  // SUCCESS
  // ========================================
  logSection('All Tests Passed!');
  console.log('\nSummary:');
  console.log(`  Departments created: ${createdIds.departments.length}`);
  console.log(`  Employees created: ${createdIds.employees.length}`);
  console.log(`  Skills created: ${createdIds.skills.length}`);
  console.log(`  Projects created: ${createdIds.projects.length}`);
  console.log(`  Assignments created: ${createdIds.assignments.length}`);
  console.log(`  ID Cards created: ${createdIds.idCards.length}`);
  console.log(`  Exposure Test Entities created: ${createdIds.exposureTestEntities.length}`);
  console.log(`  Acceptance Test Entities created: ${createdIds.acceptanceTestEntities.length}`);
  console.log(`  Soft Delete Test Entities created: ${createdIds.softDeleteTestEntities.length}`);
  console.log(`  Soft Delete Parents created: ${createdIds.softDeleteParents.length}`);
  console.log(`  Soft Delete Children created: ${createdIds.softDeleteChildren.length}`);
  console.log(`  Soft Delete Tags created: ${createdIds.softDeleteTags.length}`);
}

// ============================================================================
// Cleanup Helpers
// ============================================================================

async function safeDelete(path: string, description: string): Promise<boolean> {
  try {
    await DELETE(path);
    console.log(`  Deleted: ${description}`);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('404')) {
      console.log(`  Not found (already deleted): ${description}`);
      return false;
    }
    console.error(`  Failed to delete: ${description}`);
    console.error(`    Error: ${error}`);
    return false;
  }
}

async function getAllIds(endpoint: string): Promise<string[]> {
  try {
    const response = await GET<{ data: Array<{ id: string }> }>(endpoint);
    return response.data.map((item) => item.id);
  } catch (error) {
    console.error(`  Failed to fetch ${endpoint}:`, error);
    return [];
  }
}

async function cleanupManyToMany(
  parentEndpoint: string,
  parentIds: string[],
  relationshipName: string,
  description: string,
): Promise<number> {
  let deletedCount = 0;

  for (const parentId of parentIds) {
    try {
      const related = await GET<{ data: Array<{ id: string }> }>(
        `${parentEndpoint}/${parentId}/${relationshipName}`,
      );

      if (related.data && related.data.length > 0) {
        const relatedIds = related.data.map((item) => item.id);
        await DELETE(`${parentEndpoint}/${parentId}/${relationshipName}?ids=${relatedIds.join(',')}`);
        deletedCount += relatedIds.length;
        console.log(`  Removed ${relatedIds.length} ${description} relationships`);
      }
    } catch (error) {
      if (!(error instanceof Error && error.message.includes('404'))) {
        console.log(`  Could not clean ${description} for ${parentId}`);
      }
    }
  }

  return deletedCount;
}

async function runCleanup(): Promise<number> {
  console.log('\nStarting Test Data Cleanup...\n');

  let totalDeleted = 0;

  // 1. GET ALL IDS
  logSection('1. Discovering Test Data');

  logStep('Finding all assignments');
  const assignmentIds = await getAllIds('/api/assignment');
  console.log(`  Found ${assignmentIds.length} assignments`);

  logStep('Finding all employees');
  const employeeIds = await getAllIds('/api/employee');
  console.log(`  Found ${employeeIds.length} employees`);

  logStep('Finding all ID cards');
  const idCardIds = await getAllIds('/api/idcard');
  console.log(`  Found ${idCardIds.length} ID cards`);

  logStep('Finding all skills');
  const skillIds = await getAllIds('/api/skill');
  console.log(`  Found ${skillIds.length} skills`);

  logStep('Finding all projects');
  const projectIds = await getAllIds('/api/project');
  console.log(`  Found ${projectIds.length} projects`);

  logStep('Finding all departments');
  const departmentIds = await getAllIds('/api/department');
  console.log(`  Found ${departmentIds.length} departments`);

  logStep('Finding all exposure test entities');
  const exposureTestEntityIds = await getAllIds('/api/exposuretestentity');
  console.log(`  Found ${exposureTestEntityIds.length} exposure test entities`);

  logStep('Finding all acceptance test entities');
  const acceptanceTestEntityIds = await getAllIds('/api/acceptancetestentity');
  console.log(`  Found ${acceptanceTestEntityIds.length} acceptance test entities`);

  // 2. DELETE JUNCTION TABLE RECORDS
  logSection('2. Cleaning Many-to-Many Relationships');

  logStep('Removing employee-skill relationships');
  const skillRelCount = await cleanupManyToMany('/api/employee', employeeIds, 'skillList', 'employee-skill');
  totalDeleted += skillRelCount;

  logStep('Removing employee-mentor relationships (mentees)');
  const menteeRelCount = await cleanupManyToMany('/api/employee', employeeIds, 'menteeList', 'mentor-mentee');
  totalDeleted += menteeRelCount;

  logStep('Removing employee-mentor relationships (mentors)');
  const mentorRelCount = await cleanupManyToMany('/api/employee', employeeIds, 'mentorList', 'mentor-mentee');
  totalDeleted += mentorRelCount;

  logSuccess('Junction tables cleaned');

  // 3. DELETE ASSIGNMENTS
  logSection('3. Deleting Assignments');
  for (const id of assignmentIds) {
    if (await safeDelete(`/api/assignment/${id}`, `assignment ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  // 4. DELETE ID CARDS
  logSection('4. Deleting ID Cards');
  for (const id of idCardIds) {
    if (await safeDelete(`/api/idcard/${id}`, `ID card ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  // 5. DELETE EMPLOYEES
  logSection('5. Deleting Employees');
  for (const id of employeeIds) {
    if (await safeDelete(`/api/employee/${id}`, `employee ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  // 6. DELETE SKILLS
  logSection('6. Deleting Skills');
  for (const id of skillIds) {
    if (await safeDelete(`/api/skill/${id}`, `skill ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  // 7. DELETE PROJECTS
  logSection('7. Deleting Projects');
  for (const id of projectIds) {
    if (await safeDelete(`/api/project/${id}`, `project ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  // 8. DELETE DEPARTMENTS
  logSection('8. Deleting Departments');
  for (const id of departmentIds) {
    if (await safeDelete(`/api/department/${id}`, `department ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  // 9. DELETE EXPOSURE TEST ENTITIES
  logSection('9. Deleting Exposure Test Entities');
  for (const id of exposureTestEntityIds) {
    if (await safeDelete(`/api/exposuretestentity/${id}`, `exposure test entity ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  // 10. DELETE ACCEPTANCE TEST ENTITIES
  logSection('10. Deleting Acceptance Test Entities');
  for (const id of acceptanceTestEntityIds) {
    if (await safeDelete(`/api/acceptancetestentity/${id}`, `acceptance test entity ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  // 11. DELETE SOFT DELETE TEST ENTITIES (children/tags before parents)
  logSection('11. Deleting Soft Delete Test Data');

  logStep('Deleting soft-delete children');
  for (const id of createdIds.softDeleteChildren) {
    if (await safeDelete(`/api/softdeletechild/${id}`, `soft-delete child ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  logStep('Deleting soft-delete tags');
  for (const id of createdIds.softDeleteTags) {
    if (await safeDelete(`/api/softdeletetag/${id}`, `soft-delete tag ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  logStep('Deleting soft-delete parents');
  for (const id of createdIds.softDeleteParents) {
    if (await safeDelete(`/api/softdeleteparent/${id}`, `soft-delete parent ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  logStep('Deleting soft-delete test entities');
  for (const id of createdIds.softDeleteTestEntities) {
    if (await safeDelete(`/api/softdeletetestentity/${id}`, `soft-delete test entity ${id.slice(0, 8)}`)) {
      totalDeleted++;
    }
  }

  logSection('Cleanup Complete!');
  console.log(`\nSummary: Deleted ${totalDeleted} records\n`);

  return totalDeleted;
}

// ============================================================================
// Test Harness
// ============================================================================

async function waitForServer(baseUrl: string, timeoutMs: number): Promise<void> {
  const startTime = Date.now();

  while (Date.now() - startTime < timeoutMs) {
    try {
      const response = await fetch(`${baseUrl}/api/employee?limit=1`);
      if (response.ok) {
        console.log('Server is ready!');
        return;
      }
    } catch {
      // Server not ready yet, continue polling
    }
    await new Promise((resolve) => setTimeout(resolve, HEALTH_CHECK_INTERVAL_MS));
  }

  throw new Error(`Server did not become ready within ${timeoutMs}ms`);
}

Deno.test({
  name: 'integration - full API test suite',
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    let serverHandle: ServerHandle | null = null;

    try {
      console.log('Starting example server...');
      serverHandle = await startServer({ port: 3000 });

      await waitForServer(BASE_URL, SERVER_STARTUP_TIMEOUT_MS);

      console.log('\n--- Running Integration Tests ---\n');
      await runTests();

      console.log('\n--- Cleaning Up Test Data ---\n');
      await runCleanup();

      console.log('\n--- Integration Tests Complete ---\n');
    } finally {
      if (serverHandle) {
        console.log('Shutting down server...');
        await serverHandle.shutdown();
      }
    }
  },
});
