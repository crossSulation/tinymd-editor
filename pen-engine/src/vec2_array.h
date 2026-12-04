#ifndef PEN_ENGINE_VEC2_ARRAY_H
#define PEN_ENGINE_VEC2_ARRAY_H

#include <stdlib.h>
#include "vec2.h"

typedef struct {
  Vec2* items;
  int count;
  int capacity;
} Vec2Array;

static inline Vec2Array vec2_array_make(int initial_capacity) {
  Vec2Array arr;
  arr.count = 0;
  arr.capacity = initial_capacity > 0 ? initial_capacity : 8;
  arr.items = (Vec2*)malloc(sizeof(Vec2) * arr.capacity);
  return arr;
}

static inline void vec2_array_push(Vec2Array* arr, Vec2 v) {
  if (arr->count == arr->capacity) {
    arr->capacity *= 2;
    arr->items = (Vec2*)realloc(arr->items, sizeof(Vec2) * arr->capacity);
  }
  arr->items[arr->count++] = v;
}

static inline void vec2_array_free(Vec2Array* arr) {
  free(arr->items);
  arr->items = NULL;
  arr->count = 0;
  arr->capacity = 0;
}

#endif
