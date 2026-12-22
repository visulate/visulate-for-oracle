/*!
 * Copyright 2020, 2021 Visulate LLC. All Rights Reserved.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *      http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
const handlebars = require('handlebars');
const fs = require('fs');
const path = require('path');

// Return true if arg1 == arg2 else false
handlebars.registerHelper('ifEquals', function (arg1, arg2, options) {
  return (arg1 == arg2) ? options.fn(this) : options.inverse(this);
});

// JSON stringify helper
handlebars.registerHelper('json', function (context) {
  return JSON.stringify(context);
});

// Return true if arg1 != arg2 else false
handlebars.registerHelper('unlessEquals', function (arg1, arg2, options) {
  return (arg1 != arg2) ? options.fn(this) : options.inverse(this);
});

// Return true if arg appears in csv
handlebars.registerHelper('ifAppearsIn', function (arg, csv, options) {
  const list = csv.split(',');
  return (list.includes(arg)) ? options.fn(this) : options.inverse(this);
});

// Return true if arg does not in csv
handlebars.registerHelper('unlessAppearsIn', function (arg, csv, options) {
  const list = csv.split(',');
  return (list.includes(arg)) ? options.inverse(this) : options.fn(this);
});

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ALLOWED_TEMPLATE_NAME = /^[a-zA-Z0-9._-]+\.(?:hbs|mu)$/;
const TEMPLATE_DIRS = [
  path.resolve(__dirname, '../hbs-templates'),
  path.resolve(__dirname, '../config/hbs-templates')
];

function assertSafeKey(key) {
  if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key)) {
    throw new Error('Invalid template variable name');
  }
}

function resolveTemplateFile(templateName) {
  if (typeof templateName !== 'string' || !ALLOWED_TEMPLATE_NAME.test(templateName) || templateName.includes('..')) {
    throw new Error(`Invalid template name: ${String(templateName)}`);
  }
  for (const dir of TEMPLATE_DIRS) {
    if (!fs.existsSync(dir)) {
      continue;
    }
    const realDir = fs.realpathSync(dir);
    const candidate = path.resolve(realDir, templateName);
    if (!candidate.startsWith(realDir + path.sep) || !fs.existsSync(candidate)) {
      continue;
    }
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    const realFile = fs.realpathSync(candidate);
    if (realFile.startsWith(realDir + path.sep)) {
      return realFile;
    }
  }
  return null;
}

// Assign varName = varValue
handlebars.registerHelper('assign', function (varName, varValue, options) {
  assertSafeKey(varName);
  if (!options.data.root) {
    options.data.root = {};
  }
  options.data.root[varName] = varValue;
});

// Append a value to an assigned variable
handlebars.registerHelper('append', function (varName, varValue, options) {
  assertSafeKey(varName);
  if (!options.data.root) {
    options.data.root = {};
  }
  const appendedValue = options.data.root[varName] + varValue;
  options.data.root[varName] = appendedValue;
});

// Return true if value assigned to levelName is different to newLevel else false
handlebars.registerHelper('ifLevelChanged', function (levelName, newLevel, options) {
  assertSafeKey(levelName);
  if (!options.data.root) {
    options.data.root = {};
  }
  const oldLevel = options.data.root[levelName];
  if (oldLevel == newLevel) {
    return options.inverse(this);
  } else {
    options.data.root[levelName] = newLevel;
    return options.fn(this)
  }
});

// Trim trailing comma from an array
handlebars.registerHelper('formatLinks', function (objects, options) {
  let links = [];

  // Collect links from ForeignKeys, ForeignKeystothisTable, UsedBy, and Uses
  objects.forEach(result => {
    if (result.ForeignKeys && result.ForeignKeys.length) {
      result.ForeignKeys.forEach(fk => links.push(fk.LINK));
    }
    if (result.ForeignKeystothisTable && result.ForeignKeystothisTable.length) {
      result.ForeignKeystothisTable.forEach(fktt => links.push(fktt.LINK));
    }
    if (result.UsedBy && result.UsedBy.length) {
      result.UsedBy.forEach(ub => links.push(ub.LINK));
    }
    if (result.Uses && result.Uses.length) {
      result.Uses.forEach(use => links.push(use.LINK));
    }
  });

  // Return the formatted links as a string, separated by commas, and properly formatted for JSON
  // Handle empty array case to avoid invalid JSON
  if (links.length === 0) {
    return new handlebars.SafeString('');
  }
  return new handlebars.SafeString('"' + links.join('",\n    "') + '"');
});


/**
 * Mutate object by stripping space characters from keys
 * e.g. convert "Table Description" : [] to "TableDescription" : []
 *
 * @param {} object - the object to mutate
 */
function removeSpacesInKeys(object) {
  Object.keys(object).forEach(function (key) {
    if (FORBIDDEN_KEYS.has(key)) {
      delete object[key];
      return;
    }
    const newKey = key.replace(/\s+/g, '');
    if (FORBIDDEN_KEYS.has(newKey)) {
      delete object[key];
      return;
    }
    if (object[key] && typeof object[key] === 'object') {
      removeSpacesInKeys(object[key]);
    }
    if (key !== newKey) {
      object[newKey] = object[key];
      delete object[key];
    }
  });
}

/**
 * Refactor the showObject's return value for use in mustache template
 * @param {*} resultObject - objectDetails value from showObject
 */
function refactorResultObject(resultObject) {
  let refactoredObject = resultObject.map(obj => {
    let rObj = {};
    rObj[obj.title] = obj.rows;
    return rObj;
  });
  return refactoredObject
}

/**
 * Apply a handlebars template to the resultSet.
 *
 * applyTemplate can be called from the showObject function to format an object
 * report or listObjects to format a list of database objects. The resultType
 * parameter is used to indicate the source/type of data. Object report results are
 * refactored to simplify templating. Report results are passed in using the resultSet
 * parameter.
 *
 * The template is passed as a query parameter and references a handlebars or mustache
 * template in the {api-root}/config/templates directory. applyTemplate returns a promise
 * which resolves when the template has been applied or rejects if passed an invalid
 * template name. Passing a template value of 'none' resolves by returning the refactored
 * resultSet that gets passed to the template for formatting. This can be used during
 * template development.
 *
 * @param {*} resultType - 'object' or 'list'
 * @param {*} resultSet - data to pass to the template
 * @param {*} req - the http request object
 */
function applyTemplate(resultType, resultSet, req) {
  return new Promise(function (resolve, reject) {
    const template = req.query.template;
    let resultObject = new Object();
    resultObject.runDate = new Date().toDateString();
    resultObject.protocol = req.protocol;
    resultObject.host = req.headers.host;
    resultObject.url = req.url;
    resultObject.params = req.params;
    resultObject.queryParams = req.query;
    resultType === 'object' ?
      resultObject.results = refactorResultObject(resultSet) : resultObject.results = resultSet;
    removeSpacesInKeys(resultObject);

    if (template === 'none') {
      resolve(resultObject);
    } else {
      // Read template populated by ConfigMap if it exists else use default template.
      // Strictly constrain template name and canonical path to allowed template directories.
      let templateFile;
      try {
        templateFile = resolveTemplateFile(template);
      } catch (validationErr) {
        reject(validationErr.message);
        return;
      }
      if (!templateFile) {
        reject(`Template ${template} not found`);
        return;
      }
      fs.readFile(templateFile, 'utf8', (err, tpl) => {
        if (err) {
          reject(`Template ${template} not found`);
          return;
        }
        try {
          const compiledTemplate = handlebars.compile(tpl);
          const transformed = compiledTemplate(resultObject);
          resolve(transformed)
        } catch (error) {
          reject(`Template error: "${error}"`);
          return;
        }
      });
    }
  });
}

module.exports.applyTemplate = applyTemplate;
module.exports.resolveTemplateFile = resolveTemplateFile;