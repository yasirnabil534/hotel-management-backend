import { ApiProperty } from '@nestjs/swagger';
import {
  IsIn,
  IsArray,
  IsString,
  IsNotEmpty,
  IsOptional,
} from 'class-validator';

export class CreateCategoryDto {
  @IsOptional()
  @IsIn(['MAIN', 'SUB'])
  @ApiProperty({ required: false, enum: ['MAIN', 'SUB'] })
  kind?: 'MAIN' | 'SUB';
  @ApiProperty({ description: 'The name of the category' })
  @IsString()
  @IsNotEmpty()
  name: string;
  @IsOptional() @IsArray() @IsString({ each: true }) images?: string[];

  @ApiProperty({
    description: 'The ID of the service this category belongs to',
  })
  @IsString()
  @IsNotEmpty()
  serviceId: string;

  @ApiProperty({ description: 'The ID of the hotel this category belongs to' })
  @IsString()
  @IsNotEmpty()
  hotelId: string;

  @ApiProperty({
    required: false,
    description: 'Parent category id — omit for top-level',
  })
  @IsOptional()
  @IsString()
  parentId?: string;
}

export class UpdateCategoryDto {
  @ApiProperty({ description: 'The name of the category', required: false })
  @IsOptional()
  @IsString()
  name?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) images?: string[];

  @ApiProperty({
    required: false,
    description:
      'Parent category id — set to null to promote to top-level, omit to leave parent unchanged',
  })
  @IsOptional()
  @IsString()
  parentId?: string | null;
}
